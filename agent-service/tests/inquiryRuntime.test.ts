import { describe, expect, it, vi } from "vitest";
import type { AgentMessage, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { BackendApiError, BackendClient } from "../src/backendClient.js";
import { createInquiryQueryTools } from "../src/inquiry/queryTools.js";
import { createAskMetricTools } from "../src/tools/index.js";
import { createTopicQueryTool } from "../src/inquiry/topics/tool.js";
import { testLoanPlan, testPlanMetrics } from "./topicPlanFixture.js";
import {
  createInquiryAnswerTool,
  inquiryAfterTool,
  inquiryAnswerAttempts,
  inquiryBudgetExhausted,
  inquiryPayload,
  inquiryRecoveryAvailable,
  inquiryResponse,
  inquirySystemPrompt,
  inquiryToolAdmission,
} from "../src/inquiry/runtime.js";
import { CONVERSATION_REPLY, CONVERSATION_ROUTE_CORRECTION, conversationRouteCorrectionId, createConversationReplyTool } from "../src/tools/turnContract.js";
import { createPartialAnalysisTool, PARTIAL_ANALYSIS } from "../src/tools/partialAnalysis.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";

describe("正文交付通道提示", () => {
  it.each([false, true])("专题报告的交付字段在流式开关为 %s 时均对模型可见", (streaming) => {
    const prompt = inquirySystemPrompt("2026-12-08", false, streaming);
    expect(prompt).toContain('document_kind="report"');
  });

  it.each([false, true])("通用提示不预置损益公式和盈利分析方法，专题开关为 %s", topicsEnabled => {
    const prompt = inquirySystemPrompt("2026-10-28", true, true, topicsEnabled);
    expect(prompt).not.toContain("拨备前利润");
    expect(prompt).not.toContain("信用减值损失");
    expect(prompt).not.toContain("盈利专题");
    expect(prompt).not.toContain("收入结构或集中度");
  });

  it("默认及关闭流式时保留自然 assistant 正文契约", () => {
    const prompt = inquirySystemPrompt("2026-10-28");
    expect(prompt).toBe(inquirySystemPrompt("2026-10-28", false, false));
    expect(prompt).toContain("普通取值和比较直接写正常assistant正文");
    expect(prompt).not.toContain("analysis_answer只提交一份body");
    expect(prompt).not.toContain("diagnosis");
  });

  it.each([false, true])(
    "流式开启后统一使用一份正文，目标协议开关仍独立：%s",
    (targetContext) => {
      const prompt = inquirySystemPrompt("2026-10-28", targetContext, true);
      expect(prompt).toContain("直接调用analysis_answer，不先输出assistant正文");
      expect(prompt).not.toContain("analysis_answer只提交一份body");
      expect(prompt).not.toContain("diagnosis");
      expect(prompt.includes("attribution_request=true")).toBe(targetContext);
      expect(prompt).not.toContain("source.excerpt逐字摘录");
      expect(prompt).toContain("没有筛选结论不能推断零命中");
      expect(prompt).not.toContain("report_layout");
      expect(prompt).toContain("charts");
      expect(prompt).not.toContain("不把全文封装成工具参数");
      expect(prompt.includes("普通问数参考资料中的current_target")).toBe(targetContext);
      expect(prompt.includes("comparison_conclusions")).toBe(targetContext);
      expect(prompt.includes("attribution_refs")).toBe(targetContext);
      expect(prompt).toContain("才用respond_without_business_action的greeting");
      expect(prompt).toContain("respond_without_business_action的clarification");
      expect(prompt).toContain("用business_explanation和answer");
    },
  );
});

describe("流式正文的模型输出协议", () => {
  it("实际发送的工具参数均声明对象类型，保留历史回读与选图的互斥分支", () => {
    const tools = createAskMetricTools({topicsEnabled: true}).map(({name, parameters}) => ({function: {name, parameters}}));
    const visible = inquiryPayload({tools}, [], true).tools;
    for (const name of ["session_history_read", "analysis_chart"]) {
      const original = tools.find(tool => tool.function.name === name)?.function.parameters;
      expect(original).toHaveProperty("anyOf");
      expect(visible).toContainEqual({function: {name, parameters: {...original, type: "object"}}});
    }
    if (!Array.isArray(visible)) throw new Error("工具列表缺失");
    for (const item of visible) expect(item).toHaveProperty("function.parameters.type", "object");
  });

  it("只发送必填的 body，原工具仍可校验旧正文", () => {
    const {name, parameters} = createInquiryAnswerTool();
    const evidence: AgentMessage = {
      role: "toolResult", toolCallId: "query", toolName: "metric_query", content: [], timestamp: 0,
      isError: false, details: {kind: "analysis_evidence", status: "succeeded"},
    };
    const tools = [{function: {name, parameters}}, {name, input_schema: parameters}, {name, parameters}];
    const visible = inquiryPayload({tools}, [evidence]).tools;
    const schema = {required: ["body"], properties: {body: parameters.properties.body}};
    expect(visible).toMatchObject([{function: {parameters: schema}}, {input_schema: schema}, {parameters: schema}]);
    expect(JSON.stringify(visible)).not.toContain("diagnosis");
    expect(parameters.properties).toHaveProperty("diagnosis");
    const description = JSON.stringify(visible);
    expect(description).toContain("{{e1.v1|change}}");
    expect(description).toContain("{{e1.v1|signed}}");
    expect(description).toContain("{{e1.v1|direction}}");
    expect(description).toContain("{{e1.v1|format=raw}}");
    expect(inquirySystemPrompt("2026-10-28")).not.toContain("同比减少{{e1.v1|magnitude}}");
  });

  it.each([false, true])("SSE=%s 保持可用动作不变，只约束输出通道", (streaming) => {
    const tools = [
      ...["metric_query", "analysis_chart", "analysis_answer", CONVERSATION_REPLY].map((name) => ({
        function: { name },
      })),
    ];
    const evidence: AgentMessage = {
      role: "toolResult",
      toolCallId: "query",
      toolName: "metric_query",
      content: [],
      timestamp: 0,
      isError: false,
      details: { kind: "analysis_evidence", status: "succeeded" },
    };
    expect(inquiryPayload({ tools }, [], streaming)).toMatchObject({
      tool_choice: streaming ? "required" : "auto",
      tools: [tools[0], tools[1], tools[3]],
    });
    expect(inquiryPayload({ tools }, [evidence], streaming)).toMatchObject({
      tool_choice: streaming ? "required" : "auto",
      tools: tools.slice(0, 3),
    });
    const closing = Array.from({ length: 16 }, () => evidence);
    expect(inquiryPayload({ tools }, closing, streaming)).toMatchObject({
      tool_choice: streaming ? "required" : "auto",
      tools: [tools[2]],
    });
  });
  it("没有可用工具时不向模型发送无法满足的必选工具约束", () => {
    expect(inquiryPayload({ tools: [] }, [], true)).toMatchObject({
      tools: [],
      tool_choice: "auto",
    });
  });
});

describe("计算工具按已有事实提供", () => {
  const tools = ["metric_query", "analysis_read", "analysis_calculate", "analysis_answer"].map(name => ({name}));
  const fact = (ref: string, overrides: Record<string, unknown> = {}) => ({
    ref, type: "fact", fact_id: `fact:${ref}`, metric_code: "M1", org_code: "A",
    date: "2026-07-31", value: "100", unit: "元", ...overrides,
  });
  const source = (facts: unknown[], overrides: Record<string, unknown> = {}) => ({
    kind: "analysis_evidence", status: "succeeded", run_ref: "run-1", execution_turn_id: "op-1",
    metric_descriptors: [{code: "M1", binding_ref: "signed:M1:v1", unit: "元"}],
    evidence_items: facts, ...overrides,
  });
  const receipt = (details: unknown, toolName = "metric_query"): AgentMessage => ({
    role: "toolResult", toolCallId: `${toolName}-result`, toolName, content: [],
    details, isError: false, timestamp: 0,
  });
  const visible = (messages: AgentMessage[]) => inquiryPayload({tools}, messages).tools;

  it("没有共同日时仍由模型在正文说明限制及建议，不强制拆字段", () => {
    const answer = createInquiryAnswerTool();
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const missing = source([fact("f1")], {
      execution_mode: "inquiry", plan: {steps: [{method: "observe"}]},
      common_date_status: "missing", query_execution: {status: "completed"},
    });
    const project = (overrides: Record<string, unknown>) => inquiryPayload({
      tools: [{name: answer.name, parameters: answer.parameters}],
    }, [receipt({...missing, ...overrides})], true, "native", request).tools;
    expect(project({})).toHaveProperty("0.parameters.properties.body.description", expect.stringContaining("不作同日比较"));
    expect(project({})).not.toHaveProperty("0.parameters.properties.missing_inputs");
    for (const other of [
      {common_date_status: "unverified"}, {common_date_status: undefined},
      {execution_turn_id: "previous"}, {query_execution: {status: "partial"}},
      {tasks: [{status: "succeeded", truncated: true}]},
    ]) {
      expect(project(other)).not.toHaveProperty("0.parameters.properties.missing_inputs");
      expect(project(other)).toHaveProperty("0.parameters.required", ["body"]);
    }
    expect(answer.parameters.required ?? []).not.toContain("missing_inputs");
  });

  it("查空也使用非空正文，解释判断边界和后续要求，其他状态保留原有取证能力", () => {
    const answer = createInquiryAnswerTool();
    const empty = source([], {rows: [], row_count: 0, execution_mode: "inquiry", plan: {steps: [{method: "observe"}]},
      query_execution: {status: "completed"}, data_availability: {status: "no_values"}});
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    function projected(...details: unknown[]) {
      const payload = inquiryPayload({tools: [{name: answer.name, parameters: answer.parameters}]},
        details.map(item => receipt(item)), true, "native", request);
      return payload.tools;
    }
    const plain = projected(empty, {...empty, run_ref: "another", data_availability: {status: "no_records"}});
    expect(plain).toMatchObject([{parameters: {required: ["body"]}}]);
    expect(plain).toHaveProperty("0.description", expect.not.stringContaining("charts"));
    expect(plain).toHaveProperty("0.parameters.properties.body.minLength", 1);
    expect(plain).toHaveProperty("0.parameters.properties.body.description", expect.stringContaining("不能推算变化"));
    expect(plain).toHaveProperty("0.parameters.properties.document_kind");
    expect(plain).not.toHaveProperty("0.parameters.properties.missing_inputs");
    expect(plain).not.toHaveProperty("0.parameters.properties.charts");
    for (const extra of [{topic_execution: {completed: true}}, {data_availability:{status:"null_values"}},
      {plan: {steps: [{method: "trend"}]}}, {plan: {steps: [{method: "compare"}]}}]) {
      expect(projected({...empty, ...extra})).not.toHaveProperty("0.parameters.properties.charts");
    }
    for (const other of [
      source([fact("f1")], {run_ref: "another"}), {...empty, query_execution: {status: "failed"}},
      {...empty, execution_turn_id: "previous"},
    ]) {
      expect(projected(empty, other)).toMatchObject([{parameters: {required: ["body"],
        properties: {body: {minLength: 1}, charts: answer.parameters.properties.charts}}}]);
    }
  });

  it("同日同口径金额可跨指标测算，空结果或跨日期的不同指标不提供计算", () => {
    expect(visible([])).toEqual(tools.slice(0, 2));
    const one = source([fact("a")]);
    const other = source([fact("b", {metric_code: "M2"})], {
      run_ref: "run-2", metric_descriptors: [{code: "M2", binding_ref: "signed:M2:v1", unit: "元"}],
    });
    expect(visible([receipt(one), receipt(other)])).toEqual(tools);
    expect(visible([receipt(one), receipt({...other,
      evidence_items: [fact("c", {metric_code: "M2", date: "2026-06-30"})],
    })])).toEqual([tools[0], tools[1], tools[3]]);
    expect(visible([receipt(one), receipt({...other,
      metric_descriptors: [{code: "M2", binding_ref: "signed:M2:v1", unit: "%", value_encoding: "percent"}],
      evidence_items: [fact("d", {metric_code: "M2", unit: "%"})],
    })])).toEqual([tools[0], tools[1], tools[3]]);
    expect(visible([receipt(source([], {row_count: 0}))])).toEqual([tools[0], tools[1], tools[3]]);
  });

  it.each([
    {label: "同机构两期", change: {date: "2026-06-30"}},
    {label: "同日跨机构", change: {org_code: "B"}},
    {label: "同机构同日两条事实", change: {}},
  ])("$label仍提供计算，不扩大后端前置条件", ({change}) => {
    expect(visible([receipt(source([fact("a"), fact("b", change)]))])).toEqual(tools);
  });

  it("机构日期同时变化没有可比对，后续成功取数补齐后恢复", () => {
    const messages = [receipt(source([fact("a"), fact("b", {org_code: "B", date: "2026-06-30"})]))];
    expect(visible(messages)).toEqual([tools[0], tools[1], tools[3]]);
    messages.push(receipt(source([fact("c", {date: "2026-06-30"})], {run_ref: "run-2"})));
    expect(visible(messages)).toEqual(tools);
  });

  it("本轮鉴权读取的旧事实可以计算，新用户回合不会自动继承", () => {
    const old = receipt(source([fact("a"), fact("b", {date: "2026-06-30"})], {
      execution_turn_id: "old-op", result_reused: true,
    }), "analysis_read");
    expect(visible([old])).toEqual(tools);
    expect(visible([old, {role: "user", content: "下一问", timestamp: 1}])).toEqual(tools.slice(0, 2));
  });

  it("混合批次按各来源完整事实判断，不因失败分项或不适用指标关闭合法计算", () => {
    const details = {kind: "semantic_results", status: "partial", results: [
      {kind: "inquiry_query_error", status: "error"},
      source([fact("a"), fact("b", {date: "2026-06-30"})]),
      source([fact("ratio", {metric_code: "M2", unit: "%"})], {
        run_ref: "run-2", metric_descriptors: [{code: "M2", binding_ref: "signed:M2:v1", unit: "%", value_encoding: null}],
      }),
    ]};
    expect(visible([receipt(details)])).toEqual(tools);
  });

  it("口径版本不同的同代码事实不能组成一对，匹配版本补齐后恢复", () => {
    const messages = [receipt(source([fact("a")])), receipt(source([fact("b", {date: "2026-06-30"})], {
      run_ref: "run-2", metric_descriptors: [{code: "M1", binding_ref: "signed:M1:v2", unit: "元"}],
    }))];
    expect(visible(messages)).toEqual([tools[0], tools[1], tools[3]]);
    messages.push(receipt(source([fact("c", {org_code: "B"})], {run_ref: "run-3"})));
    expect(visible(messages)).toEqual(tools);
  });

  it("明确未确认百分比编码不能提供计算，已确认编码的事实仍可计算", () => {
    const ratioFacts = [fact("a", {unit: "%"}), fact("b", {unit: "%", date: "2026-06-30"})];
    const descriptors = [{code: "M1", binding_ref: "signed:M1:v1", unit: "%", value_encoding: null}];
    expect(visible([receipt(source(ratioFacts, {metric_descriptors: descriptors}))])).toEqual([tools[0], tools[1], tools[3]]);
    expect(visible([receipt(source(ratioFacts, {metric_descriptors: [{...descriptors[0], value_encoding: "ratio"}]}))])).toEqual(tools);
  });

  it("重复回执和派生计算不能增加原始事实数量", () => {
    const one = source([fact("a"), fact("calc", {type: "calculation"})]);
    expect(visible([receipt(one), receipt(one, "analysis_read")])).toEqual([tools[0], tools[1], tools[3]]);
  });

  it.each([
    {kind: "analysis_evidence", status: "succeeded"},
    source([{ref: "old.fact", type: "fact"}], {metric_descriptors: []}),
  ])("旧回执缺少事实身份时保守保留计算，后端仍最终校验", details => {
    expect(visible([receipt(details, "analysis_read")])).toEqual(tools);
  });

  it("未来查询未回执时不猜测已有事实，完成后自然恢复", () => {
    const pending: AgentMessage = {
      role: "assistant", content: [{type: "toolCall", id: "pending", name: "metric_query", arguments: {}}],
      api: "openai-completions", provider: "test", model: "test", stopReason: "toolUse", timestamp: 0,
      usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
    };
    expect(visible([pending])).toEqual(tools.slice(0, 2));
    expect(visible([pending, receipt(source([fact("a"), fact("b", {date: "2026-06-30"})]))])).toEqual(tools);
  });
});

describe("调查交付边界", () => {
  it("执行前置条件未完成不消耗正文修正机会，总调用预算仍有限", () => {
    const missing: AgentMessage = {
      role: "toolResult",
      toolName: "analysis_answer",
      toolCallId: "target-missing",
      content: [],
      timestamp: 0,
      isError: true,
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        validation_stage: "prerequisite",
        error_code: "INQUIRY_TARGET_INCOMPLETE",
      },
    };
    const invalid: AgentMessage = {
      ...missing,
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        error_code: "ANALYSIS_REPORT_NUMBER",
      },
    };
    expect(inquiryAnswerAttempts([missing, missing])).toBe(0);
    expect(inquiryAnswerAttempts([missing, invalid, missing])).toBe(1);
    expect(inquiryToolAdmission([missing, missing], "metric_query")).toBeUndefined();
    expect(
      inquiryToolAdmission(
        Array.from({ length: 18 }, () => missing),
        "metric_query",
      )?.block.terminate,
    ).toBe(true);
  });

  it.each([
    "ANALYSIS_REPORT_EVIDENCE",
    "ANALYSIS_REPORT_REFERENCE",
    "ANALYSIS_REPORT_SCOPE",
    "ANALYSIS_FORBIDDEN",
  ])("首次取证只解除缺来源前置错误，其他证据错误继续阻止恢复：%s", (code) => {
    const failed: AgentMessage = {
      role: "toolResult",
      toolName: "analysis_answer",
      toolCallId: "failed",
      content: [],
      timestamp: 0,
      isError: true,
      details: { kind: "analysis_answer", status: "ARGUMENT_ERROR", error_code: code },
    };
    const read: AgentMessage = {
      role: "toolResult",
      toolName: "metric_query",
      toolCallId: "read",
      content: [],
      timestamp: 1,
      isError: false,
      details: { kind: "analysis_evidence", status: "succeeded", execution_turn_id: "op-1" },
    };
    expect(inquiryRecoveryAvailable([failed, read], "op-1")).toBe(
      code === "ANALYSIS_REPORT_EVIDENCE",
    );
    expect(inquiryRecoveryAvailable([read, failed, read], "op-1")).toBe(false);
    expect(inquiryRecoveryAvailable([failed, read], "op-2")).toBe(false);
  });

  it("缺证据后真正取得来源才解除该前置错误，正文失败和重复读取不会清零", () => {
    const missing: AgentMessage = {
      role: "toolResult",
      toolName: "analysis_answer",
      toolCallId: "missing",
      content: [],
      timestamp: 0,
      isError: true,
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        error_code: "ANALYSIS_REPORT_EVIDENCE",
      },
    };
    const read: AgentMessage = {
      role: "toolResult",
      toolName: "analysis_read",
      toolCallId: "read",
      content: [],
      timestamp: 1,
      isError: false,
      details: { kind: "analysis_evidence", status: "succeeded" },
    };
    const number: AgentMessage = {
      ...missing,
      toolCallId: "number",
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        error_code: "ANALYSIS_REPORT_NUMBER",
      },
    };
    expect(inquiryAnswerAttempts([missing, missing])).toBe(2);
    expect(inquiryAnswerAttempts([missing, read])).toBe(0);
    expect(inquiryAnswerAttempts([missing, read, number, read])).toBe(1);
    expect(inquiryAnswerAttempts([missing, read, number, read, number])).toBe(2);
  });

  it("普通回复和报告共享当前回合交付次数，旧回合不占用修正预算", () => {
    const attempt = (toolName: string): AgentMessage => ({
      role: "toolResult",
      toolName,
      toolCallId: toolName,
      content: [],
      timestamp: 0,
      isError: true,
      details: {
        kind: toolName === CONVERSATION_REPLY ? "conversation_reply" : "analysis_answer",
        status: "ARGUMENT_ERROR",
      },
    });
    const messages: AgentMessage[] = [
      attempt(CONVERSATION_REPLY),
      { role: "user", content: "当前问题", timestamp: 1 },
      attempt(CONVERSATION_REPLY),
      attempt("analysis_answer"),
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(2);
    expect(
      inquiryAnswerAttempts([...messages, { role: "user", content: "下一问", timestamp: 2 }]),
    ).toBe(0);
  });

  it("交付预算耗尽仅接受服务端恢复身份，不能伪造固定失败说明", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        isError: false,
        timestamp: 0,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      ...Array.from({ length: 2 }, (_, index): AgentMessage => ({
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: `failed-${index}`,
        content: [],
        timestamp: index + 1,
        isError: true,
        details: { kind: "analysis_answer", status: "ARGUMENT_ERROR" },
      })),
    ];
    expect(
      inquiryToolAdmission(messages, CONVERSATION_REPLY, { answer: "余额为238亿元。" }),
    ).toMatchObject({ block: { terminate: true } });
    expect(inquiryToolAdmission(messages, "metric_query")).toMatchObject({
      block: { terminate: true },
    });
    expect(
      inquiryToolAdmission(messages, CONVERSATION_REPLY, {
        answer: "本次未能完成回答，请稍后重试。",
      }),
    ).toMatchObject({block:{terminate:true}});
    const toolCallId = "inquiry-recovery-op";
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {reply_type:"runtime_recovery"},
      {operationId:"op", toolCallId, conversation: {toolCallId, reason:"incomplete"}})).toBeUndefined();
  });

  it("回答修正期间保留预算内的补查和图表工具", () => {
    const tools = [
      { name: "metric_query" },
      { name: "metric_availability" },
      { name: "analysis_chart" },
      { name: "analysis_answer" },
      { name: CONVERSATION_REPLY },
    ];
    expect(inquiryPayload({ tools }, []).tools).toEqual([...tools.slice(0, 3), tools[4]]);
    expect(inquiryToolAdmission([], "metric_availability")).toBeUndefined();
    const queried: AgentMessage = {
      role: "toolResult",
      toolName: "metric_query",
      toolCallId: "query",
      content: [],
      timestamp: 0,
      isError: false,
      details: { kind: "analysis_evidence", status: "succeeded" },
    };
    expect(inquiryPayload({ tools }, [queried]).tools).toEqual(tools.slice(0, 4));
    const attempted: AgentMessage[] = [
      queried,
      {
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: "attempt",
        content: [],
        details: { kind: "analysis_answer", status: "ARGUMENT_ERROR" },
        timestamp: 0,
        isError: false,
      },
    ];
    expect(inquiryPayload({ tools }, attempted).tools).toEqual(tools.slice(0, 4));
    for (const tool of ["metric_availability", "metric_query", "analysis_read", "analysis_chart"])
      expect(inquiryToolAdmission(attempted, tool)).toBeUndefined();
  });
  it("取数后被拒绝的普通出口不占用首次报告的修正机会", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        timestamp: 0,
        isError: false,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      {
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: "wrong-exit",
        content: [],
        timestamp: 1,
        isError: true,
      },
      {
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: "first-report",
        content: [],
        timestamp: 2,
        isError: false,
        details: {
          kind: "analysis_answer",
          status: "ARGUMENT_ERROR",
          error_code: "ANALYSIS_REPORT_NUMBER",
        },
      },
    ];
    expect(inquiryAnswerAttempts(messages.slice(0, 2))).toBe(0);
    expect(inquiryAnswerAttempts(messages)).toBe(1);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toBeUndefined();
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY)).toMatchObject({
      block: { terminate: false },
    });
  });
  it("SDK 参数失败不挤占正文修正机会，缺少原生批次时不臆测重试轮数", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "analysis_read",
        toolCallId: "read",
        content: [],
        timestamp: 0,
        isError: false,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      {
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: "wrong-exit",
        content: [],
        timestamp: 1,
        isError: true,
      },
      ...Array.from({ length: 2 }, (_, index): AgentMessage => ({
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: `schema-${index}`,
        content: [],
        timestamp: index + 2,
        isError: true,
      })),
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toBeUndefined();
  });
  it("取数前的普通回复失败不能被后续取数清零", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: "first-reply",
        details: { kind: "conversation_reply", status: "ARGUMENT_ERROR" },
        content: [],
        timestamp: 0,
        isError: true,
      },
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        timestamp: 1,
        isError: false,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      {
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: "wrong-exit",
        content: [],
        timestamp: 2,
        isError: true,
      },
      {
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: "first-report",
        details: { kind: "analysis_answer", status: "ARGUMENT_ERROR" },
        content: [],
        timestamp: 3,
        isError: true,
      },
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(2);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toMatchObject({
      block: { terminate: true },
    });
  });
  it("无证据回复失败后仍只提供普通出口，上一轮证据不能改变本轮收尾", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "old-query",
        content: [],
        timestamp: 0,
        isError: false,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      { role: "user", content: "解释一下统计口径", timestamp: 1 },
      {
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: "first-reply",
        details: { kind: "conversation_reply", status: "ARGUMENT_ERROR" },
        content: [],
        timestamp: 2,
        isError: true,
      },
    ];
    const tools = [
      { function: { name: "analysis_answer" } },
      { function: { name: CONVERSATION_REPLY } },
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(1);
    expect(inquiryPayload({ tools }, messages).tools).toEqual([tools[1]]);
  });
  it("总工具预算用尽后仅允许收尾，新的用户回合重新计算预算", () => {
    const exhausted: AgentMessage[] = Array.from({ length: 16 }, (_, index) => ({
      role: "toolResult",
      toolName: "metric_query",
      toolCallId: `query-${index}`,
      content: [],
      timestamp: 0,
      isError: false,
      details: { kind: "analysis_evidence", status: "succeeded" },
    }));
    const tools = [{ name: "metric_query" }, { name: "analysis_answer" }];
    expect(inquiryPayload({ tools }, exhausted).tools).toEqual([{ name: "analysis_answer" }]);
    expect(inquiryToolAdmission(exhausted, "metric_query")).toMatchObject({
      block: { terminate: false },
    });
    expect(inquiryToolAdmission(exhausted, "analysis_answer")).toBeUndefined();
    expect(
      inquiryToolAdmission(
        [...exhausted, { role: "user", content: "换一家机构", timestamp: 1 }],
        "metric_query",
      ),
    ).toBeUndefined();
  });
  it("被拒绝的错误出口仍占总工具预算，不形成无上限重试", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        timestamp: 0,
        isError: false,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      ...Array.from({ length: 15 }, (_, index): AgentMessage => ({
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: `wrong-exit-${index}`,
        content: [],
        timestamp: index + 1,
        isError: true,
      })),
    ];
    const tools = [
      { name: "metric_query" },
      { name: "analysis_answer" },
      { name: CONVERSATION_REPLY },
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    expect(inquiryPayload({ tools }, messages).tools).toEqual([{ name: "analysis_answer" }]);
    expect(inquiryToolAdmission(messages, "metric_query")).toMatchObject({
      block: { terminate: false },
    });
    expect(inquiryToolAdmission(messages, "analysis_answer")).toBeUndefined();
  });
  it.each([
    "请确认截至2026年8月27日的客户统计口径。",
    "是近30天活跃客户数，还是个人有效贷款客户数？",
    "1. 个人贷款客户；2. 收单商户。请确认您指哪一种。",
  ])("日期、指标名称数字和编号不能阻断澄清：%s", (answer) => {
    expect(inquiryToolAdmission([], CONVERSATION_REPLY, { answer })).toBeUndefined();
  });
  it("只有目录检索时，预算耗尽仍提供澄清出口而不强行要求数值证据", () => {
    const exhausted: AgentMessage[] = Array.from({ length: 16 }, (_, index) => ({
      role: "toolResult",
      toolName: "metric_search",
      toolCallId: `search-${index}`,
      content: [],
      timestamp: 0,
      isError: false,
      details: { kind: "analysis_catalog", status: "succeeded" },
    }));
    const tools = [
      { name: "metric_query" },
      { name: "analysis_answer" },
      { name: CONVERSATION_REPLY },
    ];
    expect(inquiryPayload({ tools }, exhausted).tools).toEqual([{ name: CONVERSATION_REPLY }]);
    expect(inquiryToolAdmission(exhausted, CONVERSATION_REPLY)).toBeUndefined();
    expect(inquiryToolAdmission(exhausted, "metric_query")).toMatchObject({
      block: { terminate: false },
    });
  });
  it("已有真实取数结果时，不能改用普通回复绕过事实交付", () => {
    const queried: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        isError: false,
        timestamp: 0,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
    ];
    expect(
      inquiryToolAdmission(queried, CONVERSATION_REPLY, { answer: "余额为未经核验的值。" }),
    ).toMatchObject({ block: { terminate: false } });
  });
  it("普通说明允许没有业务数值的编号步骤", () => {
    expect(
      inquiryToolAdmission([], CONVERSATION_REPLY, {
        answer: "1. 请说明机构。\n2. 请说明统计期。",
      }),
    ).toBeUndefined();
  });
  it.each(["metric_query", "analysis_answer", CONVERSATION_REPLY])(
    "终态后阻止同批尾随工具：%s",
    (name) => {
      const messages: AgentMessage[] = [
        {
          role: "toolResult",
          toolName: "analysis_answer",
          toolCallId: "done",
          content: [],
          details: { kind: "business_report", status: "succeeded" },
          timestamp: 0,
          isError: false,
        },
      ];
      expect(inquiryToolAdmission(messages, name)).toMatchObject({ block: { terminate: true } });
    },
  );
});

describe("连续无进展的原生工具批次", () => {
  function batch(
    id: string,
    results: Array<{
      name?: string;
      failed?: boolean;
      details?: unknown;
      args?: Record<string, unknown>;
    }>,
    pending = 0,
  ): AgentMessage[] {
    const calls = results.map((result, index) => ({
      type: "toolCall" as const,
      id: `${id}-${index}`,
      name: result.name ?? "metric_query",
      arguments: result.args ?? {},
    }));
    return [
      {
        role: "assistant",
        content: calls,
        api: "openai-completions",
        provider: "isolated",
        model: "isolated",
        stopReason: "toolUse",
        timestamp: 0,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      ...results.slice(0, results.length - pending).map((result, index): AgentMessage => ({
        role: "toolResult",
        toolCallId: `${id}-${index}`,
        toolName: result.name ?? "metric_query",
        content: [],
        timestamp: 0,
        isError: result.failed ?? true,
        details: result.details,
      })),
    ];
  }

  it("首次空检索和不同请求的整批复用不关闭调查，仍可正常交付缺口", () => {
    const tools = ["metric_search", "metric_query", "analysis_answer", CONVERSATION_REPLY].map(name => ({name}));
    const catalog = (keyword: string, reused = false) => ({name: "metric_search", failed: false,
      args: {keywords: [keyword]}, details: {kind: "analysis_catalog", status: "succeeded",
        no_new_evidence: reused, search_summary: {candidate_count: 0, has_more: false, reused, exhausted: false}}});
    const messages = ["股利", "现金分红", "利润分配"].flatMap((keyword, index) => batch(`new-${index}`, [catalog(keyword)]));
    const openTools = [tools[0], tools[1], tools[3]];
    expect(inquiryPayload({tools}, messages, true).tools).toEqual(openTools);
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k1"]})).toBeUndefined();
    messages.push(...batch("reuse-one", [catalog("股利", true)]));
    expect(inquiryPayload({tools}, messages, true).tools).toEqual(openTools);
    messages.push(...batch("reuse-two", [catalog("现金分红", true)]));
    expect(inquiryPayload({tools}, messages, true).tools).toEqual(openTools);
    expect(inquiryBudgetExhausted(messages)).toBe(false);
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["其他指标"]})).toBeUndefined();
    const answer = "本次检索未找到适用指标，暂时无法给出金额。";
    const reply = batch("reply", [{name: CONVERSATION_REPLY, args: {answer}}])[0];
    if (reply?.role !== "assistant") throw new Error("缺少交付调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {answer})).toBeUndefined();
    expect(inquiryResponse({...reply, stopReason: "toolUse"}, request, messages)).toEqual(reply);
    messages.push(...batch("invalid-reply", [{name: CONVERSATION_REPLY,
      details: {kind: "conversation_reply", status: "ARGUMENT_ERROR", retryable: true}}]));
    expect(inquiryBudgetExhausted(messages)).toBe(false);
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {answer})).toBeUndefined();
    expect(inquiryPayload({tools}, messages, true).tools).toEqual(openTools);
  });

  describe("空目录无进展时按下一批动作恢复", () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    request.originalMessage = "民营企业数和赚了多少钱分别是多少？";
    const empty = (id: string, keyword: string, extra: Record<string, unknown> = {}) => {
      const messages = batch(id, [{name: "metric_search", failed: false, args: {keywords: [keyword]},
        details: {kind: "analysis_catalog", status: "succeeded", execution_turn_id: request.operationId}}]);
      const receipt = messages[1];
      if (receipt?.role !== "toolResult") throw new Error("缺少目录回执");
      receipt.content = [{type: "text", text: JSON.stringify({results: [{keyword, page: 1, page_size: 12,
        total: 0, has_more: false, matches: [], semantic_retrieval: {status: "disabled"}, ...extra}]})}];
      return messages;
    };
    const search = (keywords: string[]) => ({name: "metric_search", args: {keywords}});
    function next(messages: AgentMessage[], ...calls: Array<{name: string; args: Record<string, unknown>}>) {
      const assistant = batch("next", calls)[0];
      if (assistant?.role !== "assistant") throw new Error("缺少模型动作");
      return inquiryResponse({...assistant, stopReason: "toolUse"}, request, messages).content;
    }
    const first = empty("first", "民营企业数");
    const stalled = [...first, ...empty("alternative", "民企户数")];
    it("给替代表达调查机会，下一批全部是已核实的空页时直接交付目录缺口", async () => {
      expect(next(first, search(["民企户数"]))[0]).toMatchObject({name: "metric_search"});
      for (const keyword of ["民营企业数", "民企户数"]) {
        const content = next(stalled, search([keyword]));
        expect(content).toMatchObject([{name: CONVERSATION_REPLY}]);
        const call = content[0];
        if (call?.type !== "toolCall") throw new Error("缺少恢复请求");
        expect(call.arguments).toEqual({reply_type:"runtime_recovery"});
        expect(request.conversationReplyRecovery).toEqual({toolCallId:call.id,reason:"catalog_gap"});
        const result: unknown = await runTool(createConversationReplyTool(), call.arguments, request, undefined, call.id);
        expect(result).toHaveProperty("details.answer",expect.stringContaining("本轮检索"));
      }
    });
    it("原问的另一指标、混合批次、知识提供的新术语继续调查", () => {
      expect(next(stalled, search(["净利润"]))[0]).toMatchObject({name: "metric_search"});
      expect(next(stalled, search(["民营企业数", "净利润"]))[0]).toMatchObject({name: "metric_search"});
      expect(next(stalled, search(["民营企业数"]), {name: "business_knowledge_search", args: {query: "民营企业数"}}))
        .toHaveLength(2);
      const knowledge = batch("knowledge", [{name: "business_knowledge_search", failed: false,
        details: {kind: "business_knowledge_search", status: "ok", entries: [{title: "民企口径", text: "正式指标为民营企业法人户数。"}]}}]);
      expect(next([...knowledge, ...stalled], search(["民营企业法人户数"]))[0]).toMatchObject({name: "metric_search"});
    });
    it("恢复会话后仍认可目录回执给过的正式候选和别名", () => {
      const prior = batch("catalog", [{name: "metric_search", failed: false,
        details: {kind: "analysis_catalog", status: "succeeded", execution_turn_id: request.operationId,
          candidate_map: [{code: "M1", name: "个人贷款余额_含贴现当日数", aliases: ["含贴现个贷"]}]}}]);
      expect(next([...prior, ...stalled], search(["个人贷款余额_含贴现当日数", "含贴现个贷"]))[0])
        .toMatchObject({name: "metric_search"});
    });
    it("已有真实候选时，先给模型利用已有候选澄清或取数的机会", () => {
      const catalog = batch("earlier", [{name: "metric_search", failed: false,
        details: {kind: "analysis_catalog", status: "succeeded", execution_turn_id: request.operationId,
          candidate_map: [{code: "M1", name: "个人贷款余额", binding_ref: "k1"}]}}]);
      expect(next([...catalog, ...stalled], search(["民营企业数"]))[0]).toMatchObject({name: "metric_search"});
      const reused = empty("repeat", "民营企业数");
      const receipt = reused[1];
      if (receipt?.role !== "toolResult") throw new Error("缺少目录回执");
      (receipt.details as Record<string, unknown>).no_new_evidence = true;
      expect(next([...catalog, ...stalled, ...reused], search(["民营企业数"]))[0]).toMatchObject({name: CONVERSATION_REPLY});
      expect(next([...catalog, ...stalled, ...reused], {name: "metric_query", args: {metric_refs: ["k1"]}})[0])
        .toMatchObject({name: "metric_query"});
    });
    it("中途成功找到候选，随后已提醒复用空页时仍能结束已查尽的动作", () => {
      const original = empty("original", "零售贷款余额");
      const originalReceipt = original[1];
      if (originalReceipt?.role !== "toolResult") throw new Error("缺少目录回执");
      (originalReceipt.details as Record<string, unknown>).search_pages = [
        {keyword: "零售贷款余额", page: 1, page_size: 12, total: 0, has_more: false},
      ];
      const candidate = empty("candidate", "个人贷款余额", {total: 28, has_more: true, matches: [{binding_ref: "k1"}]});
      const repeated = empty("repeat", "零售贷款");
      const receipt = repeated[1];
      if (receipt?.role !== "toolResult") throw new Error("缺少目录回执");
      Object.assign(receipt.details as object, {no_new_evidence: true, reused: true, search_summary: {
        candidate_count: 0, has_more: false, reused: true, exhausted: false,
      }});
      const messages = [...original, ...candidate, ...repeated];
      expect(next(messages, search(["零售贷款余额"]))[0]).toMatchObject({name: CONVERSATION_REPLY});
      expect(next(messages, search(["其他尚未查过的贷款口径"]))[0]).toMatchObject({name: "metric_search"});
      expect(next([...original, ...candidate, ...empty("new", "零售贷款")], search(["零售贷款余额"]))[0])
        .toMatchObject({name: "metric_search"});
    });
    it("已读完的分页回执可以收束，仍在有效范围的候选页仍可查", () => {
      const former = empty("page1", "贷款客户", {total: 14, has_more: true, matches: [{binding_ref: "k1"}]});
      const receipt = former[1];
      if (receipt?.role !== "toolResult") throw new Error("缺少目录回执");
      (receipt.details as Record<string, unknown>).search_pages = [
        {keyword: "贷款客户", total: 14, has_more: true, page: 1, page_size: 12},
      ];
      const end = {total: 14, has_more: false, page: 3, pagination_status: "exhausted"};
      const messages = [...former, ...empty("page3", "贷款客户", end), ...empty("page4", "贷款客户", {...end, page: 4})];
      expect(next(messages, {name:"metric_search", args:{keywords:["贷款客户"],page:5}})[0]).toMatchObject({name: CONVERSATION_REPLY});
      expect(next(messages, {name:"metric_search", args:{keywords:["贷款客户"],page:2}})[0]).toMatchObject({name:"metric_search"});
    });
    it("早先查询服务报错后即使检索连续为空，也不能把未完成的查询报成目录缺口", () => {
      const error = batch("down", [{name:"metric_query", failed:true, details:{kind:"inquiry_query_error",status:"error",code:"HTTP_503"}}]);
      expect(next([...error, ...stalled], search(["民营企业数"]))[0]).toMatchObject({name:"metric_search"});
    });
    it("语义服务故障、存在建议或仍可翻页时保留补查", () => {
      for (const metadata of [{semantic_retrieval: {status: "unavailable"}},
        {semantic_suggestions: [{name: "企业法人户数"}]}, {has_more: true}]) {
        expect(next([...first, ...empty("changed", "民企户数", metadata)], search(["民营企业数"]))[0])
          .toMatchObject({name: "metric_search"});
      }
    });
    it("已有本轮事实则恢复正式部分报告，不能把已取得的结果说成没有", () => {
      const source = batch("query", [{failed: false, details: {kind: "analysis_evidence", status: "succeeded",
        execution_turn_id: request.operationId, run_ref: "run-current", row_count: 1, evidence_items: []}}]);
      expect(next([...source, ...stalled], search(["民营企业数"]))[0]).toMatchObject({name: PARTIAL_ANALYSIS});
    });
  });
  it("连续返回相同候选后只纠正重复首页一次，其他查询或具体澄清继续执行", () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const keyword = "利润 同期 增量";
    const search = (keywords: string[], options = {}) => ({name: "metric_search", args: {keywords, ...options}});
    const repeated = (id: string, term: string) => batch(id, [{...search([term]), failed: false, details: {
      kind: "analysis_catalog", status: "succeeded", execution_turn_id: request.operationId,
      repeated_candidate_page: true, no_new_evidence: true, search_pages: [{keyword: term, page: 1, page_size: 12}],
    }}]);
    const messages = repeated("first", "利润 同期");
    function propose(...calls: Parameters<typeof batch>[1]) {
      const assistant = batch("next", calls)[0];
      if (assistant?.role !== "assistant") throw new Error("缺少本轮工具选择");
      return inquiryResponse({...assistant, stopReason: "toolUse"}, request, messages).content;
    }
    expect(propose(search(["利润 同期"]))).toMatchObject([{name: "metric_search"}]);
    messages.push(...repeated("second", keyword));
    for (const args of [[keyword], [keyword + " 同期"]]) {
      expect(propose(search(args))).toMatchObject([{name: CONVERSATION_REPLY, id: conversationRouteCorrectionId(request.operationId)}]);
      expect(request.conversationReplyRecovery?.reason).toBe("route_correction");
    }
    const query = {name: "metric_query", args: {metric_refs: ["k1"]}};
    const choices = {name: CONVERSATION_REPLY, args: {reply_type: "clarification", missing: ["metric"], metric_choices: ["k1", "k2"]}};
    for (const call of [query, choices, search([keyword], {page: 2}), search([keyword], {page_size: 24}),
        search([keyword + " 税前"]), search(["利润 增量 同期"]), search([keyword, "营业收入"])]) {
      expect(propose(call)).toMatchObject([{name: call.name, arguments: call.args}]);
    }
    expect(propose(search([keyword]), query)).toHaveLength(2);
    messages.push({role: "toolResult", toolName: CONVERSATION_REPLY, toolCallId: conversationRouteCorrectionId(request.operationId),
      isError: false, content: [], timestamp: 0, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"}});
    expect(propose(search([keyword + " 同期"]))).toMatchObject([{name: "metric_search"}]);
  });

  it("完全相同的重复检索仅局部拦截，新成功批次解除原请求计数", () => {
    const args = {keywords: ["余额"], page: 1};
    const reused = {name: "metric_search", failed: false, args,
      details: {kind: "analysis_catalog", status: "succeeded", no_new_evidence: true}};
    const tools = ["metric_search", "metric_query", CONVERSATION_REPLY].map(name => ({name}));
    const messages = [...batch("reuse-one", [reused]), ...batch("reuse-two", [reused])];
    expect(inquiryPayload({tools}, messages).tools).toEqual(tools);
    expect(inquiryToolAdmission(messages, "metric_search", args)).toMatchObject({block: {terminate: false}});
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["利润"]})).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_search", {...args, page: 2})).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k1"]})).toBeUndefined();
    messages.push(...batch("new", [reused, {name: "metric_search", failed: false,
      args: {keywords: ["尚未检索的指标"]}, details: {kind: "analysis_catalog", status: "succeeded", no_new_evidence: false}}]));
    expect(inquiryPayload({tools}, messages).tools).toEqual(tools);
    expect(inquiryToolAdmission(messages, "metric_search", args)).toBeUndefined();
    messages.push(...batch("reuse-three", [reused]));
    expect(inquiryPayload({tools}, messages).tools).toEqual(tools);
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k1"]})).toBeUndefined();
  });

  it.each([0, 1])("目录复用后已有正式查询结果（%s行）仍走核验交付，并保留必要补查", (row_count) => {
    const source = {kind: "analysis_evidence", status: "succeeded", execution_turn_id: "op-1",
      run_ref: "run-current", row_count, evidence_items: []};
    const reused = {name: "metric_search", failed: false,
      details: {kind: "analysis_catalog", status: "succeeded", no_new_evidence: true}};
    const messages = [...batch("query", [{failed: false, details: source}]),
      ...batch("reuse-one", [reused]), ...batch("reuse-two", [reused])];
    const tools = ["metric_query", "analysis_answer", CONVERSATION_REPLY].map(name => ({name}));
    expect(inquiryPayload({tools}, messages).tools).toEqual([tools[0], tools[1]]);
    expect(inquiryBudgetExhausted(messages)).toBe(false);
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {answer: "部分指标未找到。"}))
      .toMatchObject({block: {terminate: false}});
    expect(inquiryToolAdmission(messages, "analysis_answer", {body: "已有结果仍需正式校验。"})).toBeUndefined();
    const next = batch("next", [{args: {metric_refs: ["k2"]}}])[0];
    if (next?.role !== "assistant") throw new Error("缺少继续调查调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k2"]})).toBeUndefined();
    expect(inquiryResponse({...next, stopReason: "toolUse"}, request, messages)).toEqual(next);
  });

  it("已有取数且重复调查已进入路线纠正时先交付，核验指出缺项后仍能补查", () => {
    const tools = ["metric_query", "metric_availability", "analysis_answer", CONVERSATION_REPLY].map(name => ({name}));
    const source = {kind: "analysis_evidence", status: "succeeded", execution_turn_id: "op-1",
      run_ref: "run-current", row_count: 0, evidence_items: []};
    const repeated = {name: "metric_availability", args: {page: 1}, failed: false,
      details: {kind: "data_availability", status: "succeeded", no_new_evidence: true}};
    const messages: AgentMessage[] = [...batch("query", [{failed: false, details: source}]),
      ...batch("first", [repeated]), ...batch("again", [repeated])];
    expect(inquiryPayload({tools}, messages).tools).toEqual(tools.slice(0, 3));
    messages.push({role: "toolResult", toolName: CONVERSATION_REPLY,
      toolCallId: conversationRouteCorrectionId("op-1"), isError: false, content: [],
      timestamp: 0, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"}});
    expect(inquiryPayload({tools}, messages).tools).toEqual([tools[2]]);
    messages.push(...batch("answer", [{name: "analysis_answer", details: {
      kind: "analysis_answer", status: "ARGUMENT_ERROR", validation_stage: "prerequisite",
      error_code: "INQUIRY_TARGET_INCOMPLETE",
    }}]));
    expect(inquiryPayload({tools}, messages).tools).toEqual(tools.slice(0, 3));
    expect(inquiryBudgetExhausted(messages)).toBe(false);
  });

  it("局部重复计算只拒绝原输入，正常取数及修正引用仍进入工具执行", () => {
    const args = { current_ref: "e1.v1", base_ref: "e1.v2" };
    const failure = {
      name: "analysis_calculate",
      args,
      details: {
        kind: "metric_calculate",
        status: "error",
        calculation_key: "old-key",
        error_code: "ANALYSIS_CALCULATION_METRIC_MISMATCH",
      },
    };
    const messages = [...batch("first", [failure]), ...batch("second", [failure])];
    expect(inquiryBudgetExhausted(messages)).toBe(false);
    expect(inquiryToolAdmission(messages, "analysis_calculate", args)).toMatchObject({
      block: { terminate: false },
    });
    expect(inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k2"] })).toBeUndefined();
    expect(
      inquiryToolAdmission(messages, "analysis_calculate", { ...args, base_ref: "e2.v1" }),
    ).toBeUndefined();
    const tools = [{ name: "metric_query" }, { name: "analysis_calculate" }];
    expect(inquiryPayload({ tools }, messages).tools).toEqual([tools[0]]);
    const next = batch("next", [{ args: { metric_refs: ["k2"] } }])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    expect(
      inquiryResponse(
        { ...next, stopReason: "toolUse" },
        testRequestContext({} as BackendClient, new MemoryCommandBridge()),
        messages,
      ),
    ).toEqual(next);
  });

  it("正式查空后交替重复目标拒绝和原结果时只纠正一次，保留未覆盖机构的补查", () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const target = {version: 1, ref: "target:current", operationId: request.operationId,
      sourceQuestion: "两行存款余额", topic: "存款余额", organizations: {codes: ["A", "B"], names: ["甲行", "乙行"]},
      time: {date_selection: "latest_snapshot", anchor_date: "2026-08-27"}};
    const result = {kind: "analysis_evidence", status: "succeeded", execution_turn_id: request.operationId,
      inquiry_target_snapshot: target, inquiry_date: target.time, run_ref: "empty", org_codes: ["B"],
      metric_descriptors: [], evidence_items: [], execution_mode: "inquiry", plan: {steps: [{method: "observe"}]},
      query_execution: {status: "completed"}, data_availability: {status: "no_records"}};
    const probe = {name: "metric_availability", args: {metric_refs: ["k1"], independent: true, org_names: ["乙行"]},
      details: {kind: "inquiry_query_error", status: "error", code: "INQUIRY_TARGET_INCOMPLETE"}};
    const reuse = {name: "metric_query", args: {metric_refs: ["k1"], org_names: ["乙行"]}, failed: false,
      details: {kind: "inquiry_query_reuse", status: "succeeded", no_new_evidence: true}};
    const sequence = (details: unknown) => [
      ...batch("empty", [{failed: false, details}]), ...batch("blocked", [probe]), ...batch("reuse", [reuse]),
    ];
    const messages = sequence(result);
    const propose = (...calls: Parameters<typeof batch>[1]) => {
      const next = batch("next", calls)[0];
      if (next?.role !== "assistant") throw new Error("缺少模型动作");
      return inquiryResponse({...next, stopReason: "toolUse"}, request, messages).content;
    };
    const next = batch("probe", [probe])[0];
    if (next?.role !== "assistant") throw new Error("缺少待核对的探查");
    for (const other of [
      {data_availability: {status: "available"}, evidence_items: [{type: "fact", value: "1"}]},
      {query_execution: {status: "partial"}}, {query_execution: {status: "failed"}},
      {inquiry_summary_only: true}, {execution_turn_id: "previous", result_reused: true},
    ]) {
      expect(inquiryResponse({...next, stopReason: "toolUse"}, request, sequence({...result, ...other}))).toEqual(next);
    }
    expect(propose(probe)).toMatchObject([{name: CONVERSATION_REPLY, id: conversationRouteCorrectionId(request.operationId)}]);
    messages.push({role: "toolResult", toolName: CONVERSATION_REPLY, toolCallId: conversationRouteCorrectionId(request.operationId),
      isError: false, content: [], timestamp: 0, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"}});
    const tools = ["analysis_read", "metric_query", "analysis_answer"].map(name => ({name}));
    expect(inquiryPayload({tools}, messages, true, "native", request).tools).toEqual(tools);
    expect(propose(reuse)).toMatchObject([{name: PARTIAL_ANALYSIS}]);
    for (const changes of [{org_names: ["甲行"]}, {metric_refs: ["k2"]}, {date: "2026-07-31"}]) {
      const args = {...reuse.args, ...changes};
      expect(propose(reuse, {args})).toMatchObject([{name: "metric_query"}, {name: "metric_query", arguments: args}]);
    }
    messages.push(...batch("new", [{failed: false, details: {...result, org_codes: ["A"], run_ref: "new"}}]));
    expect(propose(probe)).toMatchObject([{name: probe.name}]);
  });

  it("第三次原输入失败不结束整轮，预算内仍能换工具和修正参数", () => {
    const messages = [...batch("first", [{}]), ...batch("second", [{}])];
    const next = batch("third", [{}])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryResponse({ ...next, stopReason: "toolUse" }, request, messages)).toEqual(next);
    expect(inquiryToolAdmission(messages, "metric_query", {})).toMatchObject({ block: { terminate: false } });
    expect(inquiryToolAdmission(messages, "metric_search", { keywords: ["余额"] })).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k1"] })).toBeUndefined();
  });

  it.each([
    {tool: "metric_query", args: {date: "待确定期间"}, code: "ANALYSIS_DATE_UNRESOLVED", evidence: false},
    {tool: "metric_availability", args: {page: 1}, code: "BACKEND_UNAVAILABLE", evidence: false},
    {tool: "analysis_chart", args: {}, code: undefined, evidence: true},
  ])("连续拒绝相同 $tool 后只纠正一次，仍允许有进展的恢复", ({tool, args, code, evidence}) => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const attempted = {name: tool, args, details: code ? {kind: "inquiry_query_error", status: "error", code} : undefined};
    const messages = evidence ? batch("query", [{failed: false, details: {
      kind: "analysis_evidence", status: "succeeded", execution_turn_id: request.operationId, run_ref: "checked",
    }}]) : [];
    messages.push(...batch("first", [attempted]), ...batch("second", [attempted]), ...batch("third", [attempted]));
    const propose = (calls: Parameters<typeof batch>[1]) => {
      const next = batch("next", calls)[0];
      if (next?.role !== "assistant") throw new Error("缺少本轮工具选择");
      return inquiryResponse({...next, stopReason: "toolUse"}, request, messages);
    };
    const correction = propose([attempted]);
    expect(correction.content).toMatchObject([{name: CONVERSATION_REPLY, id: conversationRouteCorrectionId(request.operationId)}]);
    expect(request.conversationReplyRecovery?.reason).toBe("route_correction");

    messages.push({role: "toolResult", toolName: CONVERSATION_REPLY, toolCallId: conversationRouteCorrectionId(request.operationId),
      isError: false, content: [], timestamp: 0, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"}});
    const fixed = {name: tool, args: {date: "2026-07-31"}};
    const mixed = propose([attempted, fixed]);
    expect(mixed.content).toMatchObject([{name: tool, arguments: args}, {name: tool, arguments: fixed.args}]);
    const reply = code === "ANALYSIS_DATE_UNRESOLVED"
      ? {name: CONVERSATION_REPLY, args: {reply_type: "clarification", missing: ["period"]}}
      : {name: "analysis_answer", args: {body: "按已核对的证据回答。"}};
    if (evidence || code === "ANALYSIS_DATE_UNRESOLVED")
      expect(propose([reply]).content).toMatchObject([{name: reply.name, arguments: reply.args}]);
    const stopped = propose([attempted]);
    if (evidence) expect(stopped.content).toMatchObject([{name: PARTIAL_ANALYSIS, arguments: {reason: "action_incomplete"}}]);
    else {
      expect(stopped.content).toMatchObject([{name: CONVERSATION_REPLY, arguments: {reply_type: "runtime_recovery"}}]);
      expect(request.conversationReplyRecovery?.reason).toBe("incomplete");
    }
  });

  it("SDK参数失败计入总预算，失败耗尽后不能用操作承诺标记回答成功", async () => {
    const messages = Array.from({ length: 16 }, (_, index) => batch(`schema-${index}`, [{}])).flat();
    const next = batch("reply", [{ name: CONVERSATION_REPLY, args: { answer: "请稍等，我将为您执行查询。" } }])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryResponse({ ...next, stopReason: "toolUse" }, request, messages).content).toEqual([{
      type: "toolCall", id: `inquiry-recovery-${request.operationId}`,
      name: CONVERSATION_REPLY, arguments: { reply_type: "runtime_recovery" },
    }]);
    const blocked: unknown = await runTool(createConversationReplyTool(), {reply_type:"runtime_recovery"},
      request, undefined, request.conversationReplyRecovery!.toolCallId);
    expect(blocked).toMatchObject({terminate:true,details:{kind:"runtime_delivery",outcome:"incomplete"}});
  });

  it.each(["ambiguous", "missing", "not_found", "needs_confirmation"])("预算结束时%s仍允许依据真实候选澄清", (resolution_status) => {
    const messages = Array.from({ length: 15 }, (_, index) => batch(`schema-${index}`, [{}])).flat();
    messages.push(...batch("resolve", [{ details: {
      kind: "inquiry_query_error", status: "error", code: "ANALYSIS_SCOPE_UNRESOLVED", resolution_status,
    } }]));
    const next = batch("reply", [{ name: CONVERSATION_REPLY, args: { answer: "请确认需要哪家机构。" } }])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryResponse({ ...next, stopReason: "toolUse" }, request, messages)).toEqual(next);
  });

  it("预算内格式失败仍可澄清，成功目录检索后仍能解释口径", () => {
    const next = batch("reply", [{ name: CONVERSATION_REPLY, args: { answer: "请确认需要期末余额还是日均余额。" } }])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const failed = batch("schema", [{}]);
    expect(inquiryResponse({ ...next, stopReason: "toolUse" }, request, failed)).toEqual(next);
    const catalog = Array.from({ length: 15 }, (_, index) => batch(`catalog-${index}`, [{
      name: "metric_search", failed: false, details: { kind: "analysis_catalog", status: "succeeded" },
    }])).flat();
    expect(inquiryResponse({ ...next, stopReason: "toolUse" }, request, [...failed, ...catalog])).toEqual(next);
  });

  it.each([
    {question: "查前两个月末的余额", expression: "前两个月末", mismatch: false},
    {question: "以最近有数据的一期为准，往前看六个月", expression: "2月27日至8月27日", mismatch: true},
    {question: "查上个月月末，也就是上上个月月末的余额", expression: "上个月月末和上上个月月末", mismatch: true},
  ])("重复期间错误区分原文不符与实际待确认，保留模型纠正和澄清机会：$question", async ({question, expression, mismatch}) => {
    const request = testRequestContext(new BackendClient("https://backend.test.invalid", "test-token", 100),
      new MemoryCommandBridge(), {originalMessage: question});
    const args = {method: "observe", metric_refs: ["k1"], target_change: {mode: "new", time: {expression}}};
    const details = {kind: "inquiry_query_error", status: "error", code: "ANALYSIS_DATE_UNRESOLVED",
      validation_stage: "target_date", resolution: {status: "needs_confirmation", expression,
        ...(mismatch ? {metadata: {reason: "period_expression_not_grounded"}} : {})}};
    const messages = [...batch("a", [{args, details}]), ...batch("b", [{args, details}]), ...batch("blocked", [{args}])];
    const next = batch("try", [{args}])[0];
    if (next?.role !== "assistant") throw new Error("缺少重复提案");
    const respond = () => inquiryResponse({...next, stopReason: "toolUse"}, request, messages);
    respond();
    expect(request.conversationReplyRecovery?.reason).toBe("route_correction");
    messages.push({role: "toolResult", toolName: CONVERSATION_REPLY, toolCallId: conversationRouteCorrectionId(request.operationId),
      isError: false, content: [], timestamp: 0, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"}});
    const clarify = {reply_type: "clarification", missing: ["period"]};
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, clarify)).toBeUndefined();
    if (mismatch) expect(inquiryToolAdmission(messages, "metric_query", {...args,
      target_change: {mode: "new", time: {expression: question}}})).toBeUndefined();
    const call = respond().content[0];
    if (call?.type !== "toolCall" || !request.conversationReplyRecovery) throw new Error("缺少收尾调用");
    expect(request.conversationReplyRecovery.toolCallId).toBe(call.id);
    expect(request.conversationReplyRecovery.reason).toBe(mismatch ? "period_unresolved" : "period_confirmation");
    const tool = createConversationReplyTool();
    const forged: unknown = await runTool(tool, call.arguments, request);
    expect(forged).toMatchObject({isError: true});
    request.conversationReplyRecovery.toolCallId = "tc-1";
    const result: unknown = await runTool(tool, call.arguments, request);
    if (mismatch) {
      expect(result).toMatchObject({terminate: true, details: {kind: "runtime_delivery", outcome: "incomplete",
        error_code: "ANALYSIS_DATE_UNRESOLVED"}});
      expect(result).toHaveProperty("details.public_answer", expect.stringContaining("未能核实"));
      expect(JSON.stringify(result)).not.toContain("请确认");
    } else {
      expect(result).toMatchObject({terminate: true, details: {kind: "conversation_reply", status: "answered"}});
      expect(JSON.stringify(result)).toContain("统计日期");
    }
    expect(JSON.stringify(result)).not.toContain(expression);
    messages.push(...batch("timeout", [{args, details: {code: "BACKEND_TIMEOUT"}}]));
    respond();
    expect(request.conversationReplyRecovery?.reason).toBe("incomplete");
  });

  it.each(["unsupported_expression", "invalid_calendar"])("区分解析能力不足和非法日期，保留其他调查：%s", reason => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const args = {metric_refs: ["k1"], target_change: {mode: "new", time: {expression: "上月末和前月末"}}};
    const details = {kind: "inquiry_query_error", status: "error", code: "ANALYSIS_DATE_UNRESOLVED",
      validation_stage: "target_date", resolution: {status: "invalid", metadata: {reason}}};
    const messages = [...batch("a", [{args, details}]), ...batch("b", [{args, details}]), ...batch("blocked", [{args}])];
    const propose = (name: string) => {
      const next = batch("try", [{name, args}])[0];
      if (next?.role !== "assistant") throw new Error("缺少下一次提案");
      return inquiryResponse({...next, stopReason: "toolUse"}, request, messages).content;
    };
    propose("metric_query");
    expect(request.conversationReplyRecovery?.reason).toBe("route_correction");
    messages.push({role: "toolResult", toolName: CONVERSATION_REPLY, toolCallId: conversationRouteCorrectionId(request.operationId),
      content: [], timestamp: 0, isError: false, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"}});
    expect(propose("metric_availability")).toMatchObject([{name: "metric_availability"}]);
    propose("metric_query");
    expect(request.conversationReplyRecovery?.reason).toBe(
      reason === "unsupported_expression" ? "period_unresolved" : "period_confirmation",
    );
  });

  it("已落盘的最新策略与再次提出的简写是同一调用，仍然允许修改日期", () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge(), {
      inquiryTargetContext: {version: 1, time_contract: 3},
    });
    const change = {mode: "new", topic: "余额", organizations: {mode: "replace", scope: "named", names: ["测试机构"]}};
    const args = {metric_refs: ["k1"], target_change: {...change, time: null, selection: "latest"}};
    const messages = ["a", "b", "blocked"].flatMap(id => batch(id, [{args}]));
    const propose = (time: unknown) => {
      const next = batch("next", [{args: {...args, target_change: {...change, time}}}])[0];
      if (next?.role !== "assistant") throw new Error("缺少下一次提案");
      return inquiryResponse({...next, stopReason: "toolUse"}, request, messages).content;
    };
    expect(propose({expression: "六月底"})).toMatchObject([{name: "metric_query"}]);
    expect(propose("latest")).toMatchObject([{name: CONVERSATION_REPLY}]);
  });

  it("完整覆盖只剩一个日期，重复筛选相同范围后据实收尾，其他对象仍可查", async () => {
    const name = "metric_availability", day = "2026-02-28";
    const args = {metric_refs: ["k1"], target_change: {mode: "update", base_ref: "previous"}};
    const full = {kind: "data_availability", status: "succeeded", execution_turn_id: "op-1",
      availability_key: "source", availability_scope_key: "scope", mode: "overview", page: 1, page_size: 12,
      request: {dimension: "dates", org_codes: ["A"], metric_codes: ["M1"], match: "any"},
      org_names: ["甲行"], org_count: 1, metric_names: ["余额"], metric_count: 1, notice: "仅日期覆盖",
      groups: [{date_count: 1, earliest: day, latest: day, dates: [day], has_more: false}]};
    const messages = batch("source", [{name, args, failed: false, details: full}]);
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge(), {
      inquiryTargetContext: {version: 1, time_contract: 3}, turnMessages: () => Promise.resolve(messages),
    });
    for (const start of ["2025-01-01", "2026-01-01"]) {
      const range = {start, end: day};
      messages.push(...batch(start, [{name, args: {...args, ...range}, failed: false, details: {...full,
        request: {...full.request, ...range}, availability_key: start, availability_source_key: "source",
        reused: true, no_new_evidence: true}}]));
    }
    const propose = (metric: string) => {
      const proposal = batch("next", [{name, args: {...args, metric_refs: [metric], start: "2024-12-01", end: day}}])[0];
      if (proposal?.role !== "assistant") throw new Error("缺少下一次提案");
      return inquiryResponse({...proposal, stopReason: "toolUse"}, request, messages).content;
    };
    expect(propose("k2")).toMatchObject([{name}]);
    expect(propose("k1")).toMatchObject([{name: CONVERSATION_REPLY}]);
    if (!request.conversationReplyRecovery) throw new Error("缺少覆盖收尾");
    request.conversationReplyRecovery.toolCallId = "tc-1";
    const result: unknown = await runTool(createConversationReplyTool(), {reply_type: "runtime_recovery"}, request);
    expect(result).toMatchObject({terminate: true, details: {status: "answered"}});
    expect(result).toHaveProperty("details.answer", expect.stringContaining(day));
    const explain = {reply_type: "business_explanation", answer: "未经查询的金额为123元。"};
    const reply: unknown = await runTool(createConversationReplyTool(), explain, request);
    expect(reply).toHaveProperty("details.answer", expect.stringContaining(day));
    expect(JSON.stringify(reply)).not.toContain("123元");
    // 服务失败不会使相同的日期筛选产生新证据，但此时不能仅凭旧覆盖答复缺数。
    messages.unshift(...batch("error", [{name, args, failed: true, details: {status: "error", http_status: 503}}]));
    expect(propose("k1")).toMatchObject([{name: CONVERSATION_REPLY, id: conversationRouteCorrectionId(request.operationId)}]);
    full.groups[0]!.has_more = true;
    expect(propose("k1")).toMatchObject([{name}]);
    expect(await runTool(createConversationReplyTool(), explain, request)).toMatchObject({isError: true});
  });
  it.each([[], ["2026-07-31", "2026-06-30"]].map(dates => ({dates})))(
    "完整覆盖 $dates 不重复探查，只有空集允许直接说明无记录", async ({dates}) => {
      const name = "metric_availability", args = {metric_refs: ["k1"]};
      const full = {kind: "data_availability", status: "succeeded", execution_turn_id: "op-1",
        availability_key: "source", availability_scope_key: "scope", mode: "overview", page: 1, page_size: 12,
        request: {dimension: "dates", org_codes: ["A"], metric_codes: ["M1"], match: "any"},
        org_names: ["甲行"], org_count: 1, metric_names: ["余额"], metric_count: 1, notice: "仅日期覆盖",
        groups: [{scope: "any", date_count: dates.length, earliest: dates.at(-1) ?? null, latest: dates[0] ?? null,
          dates, has_more: false}]};
      const messages = batch("source", [{name, args, failed: false, details: full}]);
      for (const start of ["2026-03-01", "2025-03-01"]) {
        const range = {start, end: "2026-08-01"};
        messages.push(...batch(start, [{name, args: {...args, ...range}, failed: false, details: {...full,
          request: {...full.request, ...range}, reused: true, no_new_evidence: true, availability_source_key: "source"}}]));
      }
      const request = testRequestContext({} as BackendClient, new MemoryCommandBridge(), {
        inquiryTargetContext: {version: 1, time_contract: 3}, turnMessages: () => Promise.resolve(messages),
      });
      const next = batch("try", [{name, args}])[0];
      if (next?.role !== "assistant") throw new Error("缺少探查提案");
      inquiryResponse({...next, stopReason: "toolUse"}, request, messages);
      const recovery = request.conversationReplyRecovery;
      expect(recovery?.reason).toBe(dates.length ? "route_correction" : "date_coverage");
      if (recovery?.reason !== "date_coverage") return;
      recovery.toolCallId = "tc-1";
      const result: unknown = await runTool(createConversationReplyTool(), {reply_type: "runtime_recovery"}, request);
      expect(result).toHaveProperty("details.answer", expect.stringContaining("没有记录"));
    },
  );

  it("没有正文的能力介绍仍可提供示例，有未经核实数值时交还模型修订", async () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const reply = (reply_type: string): Promise<unknown> => runTool(createConversationReplyTool(),
      {reply_type, answer: "未经核实的余额123元"}, request);
    const help:unknown = await runTool(createConversationReplyTool(),{reply_type:"capabilities"},request);
    expect(help).toHaveProperty("details.answer", expect.stringMatching(/我行.*余额.*[？?]/));
    for (const response of [await reply("capabilities"), await reply("out_of_scope")]) {
      expect(response).toMatchObject({isError:true, details: {status:"ARGUMENT_ERROR",error_code:"CONVERSATION_VALUE"}});
      expect(response).not.toHaveProperty("details.answer");
      expect(JSON.stringify(response)).not.toContain("123元");
    }
  });

  it("按条件提交顺序发起澄清，已给出机构时只需补期间", async () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const clarify = (missing: string[]) => runTool(createConversationReplyTool(), {reply_type: "clarification", missing}, request);
    expect(await clarify(["organization", "period"])).toHaveProperty("details.answer", expect.stringMatching(/先.*机构.*再.*期间.*补齐后再查/));
    expect(await clarify(["period"])).toHaveProperty("details.answer", "请确认查询日期或期间。");
    expect(await clarify(["period"])).toHaveProperty("details.answer", expect.not.stringContaining("机构"));
  });

  it("期间与原问不符时只换取数策略不重做解析，仍可修正表达、日历和目标", () => {
    const expression = "最近一期往前六个月";
    const time = {expression, calendar: {start: "2026-02-27", end: "2026-08-27"}};
    const input = (selection: string) => ({metric_refs: ["k1"], method: "trend",
      target_change: {mode: "new", topic: "余额走势", time, selection}});
    const details = {kind: "inquiry_query_error", status: "error", code: "ANALYSIS_DATE_UNRESOLVED",
      validation_stage: "target_date", resolution: {status: "needs_confirmation", expression,
        metadata: {reason: "period_expression_not_grounded"}}};
    const first = batch("a", [{args: input("all_in_range"), details}]);
    const second = batch("b", [{args: input("available_in_range"), details}]);
    const failed = [...first, ...second];
    const next = input("latest_in_range");
    expect(inquiryToolAdmission(first, "metric_query", next)).toBeUndefined();
    expect(inquiryToolAdmission(failed, "metric_query", next)).toHaveProperty("block");
    for (const patch of [{time: {expression: "往前六个月"}}, {time: {...time, calendar: {start: "2026-03-01", end: "2026-08-27"}}},
      {topic: "收入走势"}])
      expect(inquiryToolAdmission(failed, "metric_query", {...next, target_change: {...next.target_change, ...patch}})).toBeUndefined();
    expect(inquiryToolAdmission(failed, "metric_availability", next)).toBeUndefined();
    const progress = batch("progress", [{name: "metric_availability", failed: false, details: {kind: "data_availability", status: "succeeded"}}]);
    expect(inquiryToolAdmission([...failed, ...progress], "metric_query", next)).toBeUndefined();
    const blocked = batch("blocked", [{args: next}]);
    const retry = batch("retry", [{args: input("all_in_range")}])[0];
    if (retry?.role !== "assistant") throw new Error("缺少重复提案");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryResponse({...retry, stopReason: "toolUse"}, request, [...failed, ...blocked]).content).toMatchObject([{name: CONVERSATION_REPLY}]);
  });
  it.each(["BACKEND_TIMEOUT", "INQUIRY_TARGET_INVALID", "ANALYSIS_DATE_UNRESOLVED"])(
    "其他失败 %s 不合并不同策略的重试", code => {
      const args = {target_change: {mode: "new", time: {expression: "最近一期"}, selection: "latest"}};
      const details = {code, validation_stage: "target_date", resolution: {expression: "最近一期", metadata: {reason: "unsupported_expression"}}};
      const first = batch("a", [{args, details}]);
      expect(inquiryToolAdmission(first, "metric_query", args)).toBeUndefined();
      expect(inquiryToolAdmission([...first, ...batch("b", [{args, details}])], "metric_query",
        {target_change: {...args.target_change, selection: "latest_common"}})).toBeUndefined();
    });

  it.each([false, true])("重复参数失败后保留修正输入，混合批=%s", (mixed) => {
    const messages = [...batch("first", [{}]), ...batch("second", [{}])];
    const next = batch("next", [...(mixed ? [{}] : []), { args: { metric_refs: ["k1"] } }])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    expect(
      inquiryResponse(
        { ...next, stopReason: "toolUse" },
        testRequestContext({} as BackendClient, new MemoryCommandBridge()),
        messages,
      ),
    ).toEqual(next);
  });

  it.each([
    {
      name: "metric_availability",
      args: { metric_refs: ["k1"], start: "2026-01-01", end: "2026-06-30" },
      kind: "data_availability",
    },
  ])("局部重复成功回执只限制原请求：$name", ({ name, args, kind }) => {
    const result = {
      name,
      args,
      failed: false,
      details: { kind, status: "succeeded", no_new_evidence: true },
    };
    const messages = [...batch("first", [result]), ...batch("second", [result])];
    expect(inquiryToolAdmission(messages, name, args)).toMatchObject({
      block: { terminate: false },
    });
    expect(inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k1"] })).toBeUndefined();
    expect(inquiryToolAdmission(messages, name, { ...args, page: 2 })).toBeUndefined();
  });

  it.each([0, 13])("分页耗尽total=%s后仅限制相同请求，仍允许有效分页与候选取数", (total) => {
    const discovered = batch("catalog", [{ name: "metric_search", failed: false,
      args: { keywords: ["余额"], page: total ? 2 : 1 },
      details: { kind: "analysis_catalog", status: "succeeded", execution_turn_id: "op-1", search_pages: [
        { keyword: "余额", page: total ? 2 : 1, page_size: 12, total, has_more: false, exact_refs: [] },
      ] } }]);
    const repeated = (id: string, page: number, page_size: number) => batch(id, [{
      name: "metric_search", failed: false, args: { keywords: ["余额"], page, page_size },
      details: { kind: "analysis_catalog", status: "succeeded", execution_turn_id: "op-1", no_new_evidence: true },
    }]);
    const receipt = discovered.find(message => message.role === "toolResult");
    if (!receipt || receipt.role !== "toolResult") throw new Error("缺少目录回执");
    receipt.content = [{type: "text", text: JSON.stringify({results: [{keyword: "余额", page: total ? 2 : 1,
      page_size: 12, total, has_more: false, items: []}]})}];
    const messages = [...discovered, ...repeated("first", total ? 4 : 1, 12),
      ...repeated("second", total ? 4 : 1, 12)];
    expect(inquiryToolAdmission(messages, "metric_search", { keywords: ["余额", "利润"], page: 20, page_size: 30 }))
      .toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k1"] })).toBeUndefined();
    if (total) expect(inquiryToolAdmission(messages, "metric_search", { keywords: ["余额"], page: 3, page_size: 6 }))
      .toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_search", { keywords: ["余额"], page: total ? 4 : 1, page_size: 12 }))
      .toMatchObject({ block: { terminate: false } });
    expect(inquiryToolAdmission([...messages, { role: "user", content: "重新查询", timestamp: 1 }],
      "metric_search", { keywords: ["余额"], page: 20, page_size: 30 })).toBeUndefined();
  });

  it.each([0, 1])("不同关键词全复用后仍可首次查询已有候选，新组合不共用重复预算（total=%s）", (total) => {
    const pages = ["余额", "利润"].map((keyword, index) => ({ keyword, page: 1, page_size: 12,
      total, has_more: false, exact_refs: [],
      items: total ? [{code: `M${index + 1}`, name: keyword, binding_ref: `k${index + 1}`}] : [],
      related_metrics: total ? [] : [{code: "M1", name: "关联指标", binding_ref: "k1"}],
    }));
    const binding_map = { k1: "signed:M1", "code:M1": "signed:M1", k2: "signed:M2", "code:M2": "signed:M2" };
    const messages = batch("catalog", [{ name: "metric_search", failed: false,
      args: { keywords: ["余额", "利润"] },
      details: { kind: "analysis_catalog", status: "succeeded", execution_turn_id: "op-1", binding_map, search_pages: pages },
    }]);
    const receipt = messages.find(message => message.role === "toolResult");
    if (!receipt || receipt.role !== "toolResult") throw new Error("缺少目录回执");
    receipt.content = [{type: "text", text: JSON.stringify({results: pages})}];
    const reused = {name: "metric_search", failed: false,
      details: {kind: "analysis_catalog", status: "succeeded", execution_turn_id: "op-1", binding_map, no_new_evidence: true}};
    messages.push(...batch("reuse-one", [{...reused, args: {keywords: ["余额"]}}]));
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["余额", "尚未检索的指标"]})).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k1"]})).toBeUndefined();
    messages.push(...batch("reuse-two", [{...reused, args: {keywords: ["利润"]}}]));
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["利润", "余额"]})).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["余额", "尚未检索的指标"]})).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k1"]})).toBeUndefined();
    const next = batch("first-query", [{args: {metric_refs: ["k1"]}}])[0];
    if (next?.role !== "assistant") throw new Error("缺少首次取数调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryResponse({...next, stopReason: "toolUse"}, request, messages)).toEqual(next);
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {answer: "未找到适用指标。"})).toBeUndefined();
    messages.push(...batch("new-binding", [{...reused, details: {...reused.details, no_new_evidence: false,
      binding_map: {...binding_map, k1: "signed:new-M1", "code:M1": "signed:new-M1"}}}]));
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["余额"]})).toBeUndefined();
  });

  it.each(["unavailable", "succeeded"])("语义推荐%s时，词法零命中不能合并不同页大小的恢复请求", (status) => {
    const page = { keyword: "余额", page: 1, page_size: 1, total: 0, has_more: false, exact_refs: [] };
    const messages = batch("catalog", [{ name: "metric_search", failed: false,
      args: { keywords: ["余额"], page_size: 1 },
      details: { kind: "analysis_catalog", status: "succeeded", search_pages: [page] } }]);
    const receipt = messages.find(message => message.role === "toolResult");
    if (!receipt || receipt.role !== "toolResult") throw new Error("缺少目录回执");
    receipt.content = [{ type: "text", text: JSON.stringify({ results: [{ ...page,
      items: [], semantic_retrieval: {status},
      semantic_suggestions: status === "succeeded" ? [{code: "S1", name: "建议", match_type: "semantic"}] : [],
    }] }) }];
    for (const pageSize of [1, 2]) messages.push(...batch(`repeat-${pageSize}`, [{
      name: "metric_search", failed: false, args: { keywords: ["余额"], page_size: pageSize },
      details: { kind: "analysis_catalog", status: "succeeded", no_new_evidence: false },
    }]));
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["余额"], page_size: 30})).toBeUndefined();
  });

  it("缺少分页证据时不推定越界，也不合并不同页码", () => {
    const repeated = batch("first", [{ name: "metric_search", failed: false,
      args: { keywords: ["余额"], page: 4 },
      details: { kind: "analysis_catalog", status: "succeeded" },
    }]);
    const messages = [...repeated, ...batch("second", [{ name: "metric_search", failed: false,
      args: { keywords: ["余额"], page: 9 },
      details: { kind: "analysis_catalog", status: "succeeded" },
    }])];
    expect(inquiryToolAdmission(messages, "metric_search", { keywords: ["余额"], page: 20 })).toBeUndefined();
  });

  it("局部重复不能用旧校验阶段遮住新日期换算和目标修正", () => {
    const args = { target_change: { mode: "new", topic: "理财", date: "这半年" } };
    const details = {
      kind: "inquiry_query_error",
      status: "error",
      code: "ANALYSIS_DATE_UNRESOLVED",
      correction_fields: [],
      validation_stage: "target_new:date,organizations",
      target_ref: "old",
    };
    const messages = [
      ...batch("first", [{ args, details }]),
      ...batch("second", [{ args, details }]),
    ];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toHaveProperty("block");
    expect(
      inquiryToolAdmission(messages, "metric_query", {
        ...args,
        date_calendar: { start: "2026-05-01", end: "2026-10-31" },
      }),
    ).toBeUndefined();
    expect(
      inquiryToolAdmission(messages, "metric_query", {
        target_change: {
          ...args.target_change,
          organizations: { mode: "replace", scope: "named", names: ["紫金"] },
        },
      }),
    ).toBeUndefined();
  });

  it("同一输入在两个完成批次失败后局部拒绝，新的用户回合重新计算", () => {
    const args = { metric_refs: ["k1"], date: "2026-08-27" };
    const result = { args };
    const messages = [...batch("first", [result]), ...batch("second", [result, result])];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toMatchObject({
      block: { terminate: false },
    });
    expect(
      inquiryToolAdmission(
        [...messages, { role: "user", content: "新问题", timestamp: 1 }],
        "metric_query",
        args,
      ),
    ).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query")).toBeUndefined();
  });

  it("查询失败时忽略purpose变化，避免同一业务请求绕过重复保护", () => {
    const query = {
      metric_refs: ["k1"],
      method: "observe",
      date: "2026-08-27",
      target_change: {mode: "new", topic: "不良率"},
    };
    const failure = {
      kind: "inquiry_query_error",
      status: "error",
      error_code: "INQUIRY_TARGET_REQUIRED",
    };
    const messages = [
      ...batch("first", [{args: {...query, purpose: "读取两家机构不良率"}, failed: true, details: failure}]),
      ...batch("second", [{args: {...query, purpose: "比较机构不良率"}, failed: true, details: failure}]),
    ];

    expect(inquiryToolAdmission(messages, "metric_query", {
      ...query,
      purpose: "完成不良率对比",
    })).toMatchObject({block: {terminate: false}});
  });

  it("同批重复与尚未完成的批次不算两次尝试", () => {
    const args = { metric_refs: ["k1"] },
      result = { args };
    expect(
      inquiryToolAdmission(batch("parallel", [result, result, result]), "metric_query", args),
    ).toBeUndefined();
    expect(
      inquiryToolAdmission(
        [...batch("first", [result]), ...batch("pending", [result, result], 1)],
        "metric_query",
        args,
      ),
    ).toBeUndefined();
    const orphaned = batch("orphaned", [result, result]).slice(1);
    expect(inquiryToolAdmission(orphaned, "metric_query", args)).toBeUndefined();
  });

  it("来源复用不跨工具或不同实际查询合并为整题停滞", () => {
    const details = {
      kind: "inquiry_query_reuse",
      status: "succeeded",
      no_new_evidence: true,
      run_ref: "run-1",
    };
    const args = { metric_refs: ["k1"], date: "latest" };
    const query = { args, failed: false, details };
    const read = { name: "analysis_read", args: { run_ref: "run-1" }, failed: false, details };
    const messages = [...batch("query", [query]), ...batch("read", [read])];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toBeUndefined();
    const repeated = [...messages, ...batch("query-again", [query])];
    expect(inquiryToolAdmission(repeated, "metric_query", args)).toHaveProperty("block");
    expect(inquiryToolAdmission(repeated, "analysis_read", read.args)).toBeUndefined();
    expect(
      inquiryToolAdmission(repeated, "metric_query", { ...args, date: "2026-07-31" }),
    ).toBeUndefined();
  });

  it("多来源全部复用只限制原调用，缺少指标补回后解除旧计数", () => {
    const args = { metric_refs: ["k1", "k2"] };
    const result = {
      args,
      failed: false,
      details: {
        kind: "semantic_results",
        status: "succeeded",
        no_new_evidence: true,
        evidence_refs: ["e1", "e2"],
        query_progress: { requested_metric_codes: ["M1", "M2"] },
      },
    };
    const messages = [...batch("first", [result]), ...batch("repeat", [result])];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toHaveProperty("block");
    expect(inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k3"] })).toBeUndefined();
    const progress = batch("new-facts", [
      {
        failed: false,
        details: {
          kind: "semantic_results",
          status: "partial",
          results: [{ kind: "analysis_evidence", status: "succeeded", run_ref: "new" }],
        },
      },
    ]);
    expect(
      inquiryToolAdmission(
        [...messages, ...progress, ...batch("retry", [result])],
        "metric_query",
        args,
      ),
    ).toBeUndefined();
  });

  it.each(["analysis_catalog", "data_availability"])(
    "重复%s回执不重置失败计数，新查询成功才解除",
    (kind) => {
      const args = { current_ref: "e1.v1", base_ref: "e1.v2" };
      const failed = { name: "analysis_calculate", args };
      const reused = {
        name: kind === "analysis_catalog" ? "metric_search" : "metric_availability",
        args: {},
        failed: false,
        details: { kind, status: "succeeded", no_new_evidence: true },
      };
      const messages = [
        ...batch("first", [failed]),
        ...batch("reused", [reused]),
        ...batch("second", [failed]),
      ];
      expect(inquiryToolAdmission(messages, "analysis_calculate", args)).toHaveProperty("block");
      const progress = batch("progress", [
        { failed: false, details: { kind: "analysis_evidence", status: "succeeded" } },
      ]);
      expect(
        inquiryToolAdmission(
          [...messages, ...progress, ...batch("retry", [failed])],
          "analysis_calculate",
          args,
        ),
      ).toBeUndefined();
    },
  );

  it.each([
    { focus: { org_code: "A", metric_codes: ["M2"] } },
    { focus: { org_code: "B", metric_codes: ["M1"] } },
    { focus: { org_code: "A", metric_codes: ["M1"], offset: 50 } },
  ])("analysis_read保留focus实际变化，不用旧来源键遮住新页：%j", (changed) => {
    const args = { run_ref: "run-1", focus: { org_code: "A", metric_codes: ["M1"] } };
    const reused = {
      name: "analysis_read",
      args,
      failed: false,
      details: {
        kind: "inquiry_query_reuse",
        status: "succeeded",
        no_new_evidence: true,
        run_ref: "run-1",
      },
    };
    const messages = [...batch("first", [reused]), ...batch("second", [reused])];
    expect(inquiryToolAdmission(messages, "analysis_read", args)).toHaveProperty("block");
    expect(
      inquiryToolAdmission(messages, "analysis_read", { ...args, ...changed }),
    ).toBeUndefined();
  });

  it("首次focus回读的新增可见事实解除旧计数", () => {
    const args = { run_ref: "run-1" };
    const reuse = {
      name: "analysis_read",
      args,
      failed: false,
      details: { kind: "inquiry_query_reuse", status: "succeeded", no_new_evidence: true },
    };
    const messages = [
      ...batch("first", [reuse]),
      ...batch("second", [reuse]),
      ...batch("focus", [
        {
          ...reuse,
          args: { ...args, focus: { org_code: "A", metric_codes: ["M1"] } },
          details: { ...reuse.details, topic_slice_key: "new-slice" },
        },
      ]),
      ...batch("retry", [reuse]),
    ];
    expect(inquiryToolAdmission(messages, "analysis_read", args)).toBeUndefined();
  });

  it.each([
    { org_names: ["江南"] },
    { date: "2026-07-31" },
    { metric_refs: ["k2"] },
    { method: "compare", comparisons: ["yoy"] },
    { target_ref: "target-new" },
    { date_calendar: { start: "2026-01-01", end: "2026-06-30", dates: ["2026-06-30"] } },
  ])("查询实际条件改变先重新校验，不沿用旧错误阶段：%j", (changed) => {
    const args = {
      metric_refs: ["k1"],
      scope: "named",
      org_names: ["紫金"],
      date: "这半年",
      method: "observe",
    };
    const details = {
      kind: "inquiry_query_error",
      status: "error",
      code: "ANALYSIS_BINDING_INVALID",
      correction_fields: ["metric_refs"],
      target_ref: "old-target",
      validation_stage: "binding_resolution",
    };
    const messages = [
      ...batch("first", [{ args, details }]),
      ...batch("second", [{ args, details }]),
    ];
    expect(inquiryToolAdmission(messages, "metric_query", { ...args, ...changed })).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", args)).toHaveProperty("block");
  });

  it.each([
    { topic: "贷款" },
    { mode: "update", base_ref: "other-target" },
    { date: "上个月" },
    { date_calendar: { start: "2026-05-01", end: "2026-10-31" } },
    { organizations: { mode: "add", scope: "named", names: ["江南"] } },
  ])("target_change完整参数变化仍可校验：%j", (changed) => {
    const target = {
      mode: "new",
      topic: "存款",
      date: "这半年",
      organizations: { mode: "replace", scope: "named", names: ["紫金"] },
    };
    const args = { target_change: target },
      details = {
        kind: "inquiry_query_error",
        status: "error",
        code: "INQUIRY_TARGET_INVALID",
        correction_fields: [],
        validation_stage: "target_new:date",
      };
    const messages = [
      ...batch("first", [{ args, details }]),
      ...batch("second", [{ args, details }]),
    ];
    expect(
      inquiryToolAdmission(messages, "metric_query", { target_change: { ...target, ...changed } }),
    ).toBeUndefined();
  });

  it("正式指标别名可归一，未知引用和重复次数不被错误折叠", () => {
    const details = {
      kind: "inquiry_query_error",
      status: "error",
      code: "ANALYSIS_BINDING_INVALID",
      binding_map: { k1: "binding-1", "code:M1": "binding-1", k2: "binding-2" },
    };
    const messages = [
      ...batch("first", [{ args: { metric_refs: ["k1", "k2"] }, details }]),
      ...batch("second", [{ args: { metric_refs: ["k2", "M1"] }, details }]),
    ];
    expect(
      inquiryToolAdmission(messages, "metric_query", { metric_refs: ["M1", "k2"] }),
    ).toHaveProperty("block");
    expect(
      inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k1", "k1", "k2"] }),
    ).toBeUndefined();
    expect(
      inquiryToolAdmission(messages, "metric_query", { metric_refs: ["binding-1", "k2"] }),
    ).toBeUndefined();
    expect(
      inquiryToolAdmission(messages, "metric_query", { metric_refs: ["unknown", "k2"] }),
    ).toBeUndefined();
  });

  it("正式绑定版本变化后，旧失败不能拒绝新版本输入", () => {
    const args = { metric_refs: ["k1"] };
    const details = {
      kind: "inquiry_query_error",
      status: "error",
      binding_map: { k1: "version-1", "code:M1": "version-1" },
    };
    const messages = [
      ...batch("first", [{ args, details }]),
      ...batch("second", [{ args, details }]),
    ];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toHaveProperty("block");
    const changed = { ...details, binding_map: { k1: "version-2", "code:M1": "version-2" } };
    expect(
      inquiryToolAdmission(
        [...messages, ...batch("new-version", [{ args, details: changed }])],
        "metric_query",
        args,
      ),
    ).toBeUndefined();
    const catalog = batch("catalog", [
      {
        name: "metric_search",
        failed: false,
        details: { ...changed, kind: "analysis_catalog", status: "succeeded" },
      },
    ]);
    expect(inquiryToolAdmission([...messages, ...catalog], "metric_query", args)).toBeUndefined();
  });

  it("未知参数变化先交执行器校验，参数键顺序不产生新请求", () => {
    const args = { current_ref: "e1.v1", base_ref: "e1.v2" };
    const result = { name: "analysis_calculate", args };
    const messages = [
      ...batch("first", [result]),
      ...batch("second", [{ ...result, args: { base_ref: "e1.v2", current_ref: "e1.v1" } }]),
    ];
    expect(inquiryToolAdmission(messages, "analysis_calculate", args)).toHaveProperty("block");
    expect(
      inquiryToolAdmission(messages, "analysis_calculate", { ...args, extra: true }),
    ).toBeUndefined();
    expect(inquiryToolAdmission(messages, "analysis_calculate", null)).toBeUndefined();
  });

  it("原生null参数失败不能阻断修正输入", () => {
    const messages = batch("invalid", [{ name: "analysis_calculate" }]);
    const assistant = messages[0];
    if (assistant?.role !== "assistant") throw new Error("缺少调用");
    const call = assistant.content.find((block) => block.type === "toolCall");
    if (!call) throw new Error("缺少调用");
    Object.assign(call, { arguments: null });
    expect(
      inquiryToolAdmission(messages, "analysis_calculate", {
        current_ref: "e1.v1",
        base_ref: "e1.v2",
      }),
    ).toBeUndefined();
  });

  it("同批有成功补查时解除旧失败，下一次失败仍可修正", () => {
    const args = { metric_refs: ["k1"] },
      failed = { args };
    const messages = [
      ...batch("first", [failed]),
      ...batch("progress", [
        failed,
        { failed: false, details: { kind: "analysis_evidence", status: "succeeded" } },
        failed,
      ]),
      ...batch("retry", [failed]),
    ];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toBeUndefined();
  });

  it("主题真实绑定失败只限制已重复的实际请求，允许日期换算和其他主题重验", async () => {
    const firstTopic = testLoanPlan(), secondTopic = testLoanPlan("second-plan");
    const query = createInquiryQueryTools().find((tool) => tool.name === "metric_query")!;
    const backend = new BackendClient("https://backend.test.invalid", "test-token", 100);
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("禁止实际网络访问"));
    vi.spyOn(backend, "knowledgeAnalysisPlan").mockResolvedValue({
      version: "a".repeat(64), entry: { ...firstTopic, query_policy: null },
    });
    const binding = vi.spyOn(backend, "analysisBindMetrics").mockResolvedValue({
      items: testPlanMetrics.map(metric => ({ ...metric, binding_ref: "duplicate-binding" })), missing_codes: [],
    });
    const messages: AgentMessage[] = [];
    const request = testRequestContext(backend, new MemoryCommandBridge(), {
      turnMessages: () => Promise.resolve(messages),
    });
    const topic = createTopicQueryTool(query);
    const args = { topic_id: firstTopic.id, scope: "named", org_names: ["org-1"], date: "这半年" };
    try {
      for (const id of ["first", "second"]) {
        const result = (await runTool(topic, args, request)) as AgentToolResult<unknown>;
        expect(result).toMatchObject({
          isError: true,
          details: { code: "ANALYSIS_BINDING_INVALID" },
        });
        messages.push(...batch(id, [{ name: "topic_query", args, details: result.details }]));
      }
      expect(inquiryToolAdmission(messages, "topic_query", args)).toHaveProperty("block");
      expect(
        inquiryToolAdmission(messages, "topic_query", { ...args, topic_id: secondTopic.id }),
      ).toBeUndefined();
      expect(
        inquiryToolAdmission(messages, "topic_query", {
          ...args,
          date_calendar: { start: "2026-05-01", end: "2026-10-31" },
        }),
      ).toBeUndefined();
    } finally {
      binding.mockRestore();
      network.mockRestore();
    }
  });

  it("参数通过后转入正文校验属于有效修正，仍保留下一次正文机会", () => {
    const messages = [
      ...batch("schema", [{ name: "analysis_answer" }]),
      ...batch("body", [
        {
          name: "analysis_answer",
          details: {
            kind: "analysis_answer",
            status: "ARGUMENT_ERROR",
            error_code: "ANALYSIS_REPORT_NUMBER",
          },
        },
      ]),
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(1);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toBeUndefined();
  });

  it("同类前置错误连续重复也会收敛，但不伪装成正文修正已耗尽", () => {
    const result = {
      name: "analysis_answer",
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        validation_stage: "prerequisite",
        error_code: "INQUIRY_TARGET_INCOMPLETE",
      },
    };
    const messages = [...batch("first", [result]), ...batch("second", [result])];
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toMatchObject({
      block: { terminate: true },
    });
  });

  it("交付失败批次调换顺序或增加同类调用不重置原有收敛保护", () => {
    const first = {
      name: "analysis_answer",
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        validation_stage: "prerequisite",
        error_code: "INQUIRY_TARGET_INCOMPLETE",
      },
    };
    const second = {
      ...first,
      details: { ...first.details, error_code: "ANALYSIS_REPORT_EVIDENCE" },
    };
    const messages = [
      ...batch("first", [first, second]),
      ...batch("second", [second, first, first]),
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toMatchObject({
      block: { terminate: true },
    });
  });
});

describe("调查预算关闭后的目标缺口恢复", () => {
  const time = { date_selection: "exact", start: "2026-08-27", end: "2026-08-27" };
  const target = {
    version: 1, ref: "target-1", operationId: "op-1", topic: "余额", sourceQuestion: "两行余额",
    organizations: { codes: ["A", "B"], names: ["甲机构", "乙机构"] }, time,
  };
  const source = {
    kind: "analysis_evidence",
    status: "succeeded",
    execution_turn_id: "op-1",
    run_ref: "run-current",
    org_codes: ["A"],
    inquiry_date: time,
    inquiry_target_snapshot: target,
    tasks: [],
    evidence_items: [],
  };
  const receipt = (toolName: string, details: unknown, isError = false): AgentMessage => ({
    role: "toolResult",
    toolName,
    toolCallId: `${toolName}-receipt`,
    content: [],
    timestamp: 0,
    details,
    isError,
  });
  const missing = receipt(
    "analysis_answer",
    {
      kind: "analysis_answer",
      status: "ARGUMENT_ERROR",
      retryable: true,
      validation_stage: "prerequisite",
      error_code: "INQUIRY_TARGET_INCOMPLETE",
      target_coverage: { complete: false, covered_org_codes: ["A"], missing_org_codes: ["B"] },
    },
    true,
  );
  const queried = (count = 16): AgentMessage[] =>
    Array.from({ length: count }, (_, index) => ({
      ...receipt("metric_query", source),
      toolCallId: `query-${index}`,
    }));
  const answer: AssistantMessage & { stopReason: "toolUse" } = {
    role: "assistant",
    api: "openai-completions",
    provider: "isolated",
    model: "isolated",
    content: [
      {
        type: "toolCall",
        id: "next-answer",
        name: "analysis_answer",
        arguments: { body: "未经核验的归因。" },
      },
    ],
    timestamp: 0,
    stopReason: "toolUse",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const backend = () => new BackendClient("https://backend.test.invalid", "test-token", 100);
  const requestFor = (messages: AgentMessage[]) =>
    testRequestContext(backend(), new MemoryCommandBridge(), {
      executionFlow: "inquiry_v1",
      inquiryTargetContext: {version: 1},
      turnMessages: () => Promise.resolve(messages),
      answerEvidence: () => Promise.resolve([{ ref: "e1", evidence: source }]),
    });

  it("退稿后仍使用完整正文入口，旧退稿信息不会改变本轮提交契约", () => {
    const draft: AgentMessage = {...answer, content:[{type:"toolCall", name:"analysis_answer",
      id:"analysis_answer-receipt", arguments:{body:"核实范围。\n\n余额为999元。"}}]};
    const error = {kind:"analysis_answer", status:"ARGUMENT_ERROR", error_code:"ANALYSIS_REPORT_NUMBER",
      revision:{operation_id:"op-1", paragraphs:[2]}};
    const messages = [...queried(1), draft, receipt("analysis_answer",error,true)];
    const tool = {name:"analysis_answer",parameters:{properties:{body:{type:"string"}}}};
    const result = inquiryPayload({tools:[tool]},messages,true,"native",requestFor(messages));
    expect(result.tools).toMatchObject([{parameters:{required:["body"],properties:{body:{type:"string"}}}}]);
  });

  it("终稿机会受持久回执约束，只能提交一个回答，仍有数值错误时重验本轮来源且不复用失败正文", async () => {
    const error = {kind:"analysis_answer",status:"ARGUMENT_ERROR",error_code:"ANALYSIS_REPORT_NUMBER",retryable:true};
    const first = [...queried(),receipt("analysis_answer", error, true)];
    const last = {...error, final_revision:true};
    const messages = [...first,receipt("analysis_answer",last,true)];
    const request = requestFor(messages);
    delete request.inquiryTargetContext;
    const draft = answer.content[0]!;
    const extra = {type:"toolCall" as const, id:"extra", name:"analysis_answer", arguments:{body:"不能提前消费"}};
    const query = {...extra,name:"metric_query",arguments:{}};
    expect(inquiryResponse({...answer,content:[draft, extra]},request,first).content).toEqual([draft]);
    expect(inquiryResponse({...answer,content:[draft, query]},request,first).content).toEqual([draft]);
    expect(inquiryResponse({...answer,content:[draft, query]},request,first.slice(-2)).content).toEqual([query]);
    expect(inquiryResponse({...answer,content:[query, draft]},request,messages).content).toEqual([draft]);
    const blank = {...extra, arguments:{body:"  "}};
    expect(inquiryResponse({...answer,content:[blank, draft]},request,messages).content).toEqual([draft]);
    for (const content of [[], [query], [blank], [{...extra, arguments:{}}]]) {
      const result = inquiryResponse({...answer, content}, request, messages);
      expect(result.content).toMatchObject([{name: PARTIAL_ANALYSIS, arguments:{reason:"model_failure"}}]);
    }
    const hook = (details:unknown) => ({toolName:"analysis_answer",toolCallId:"second",details} as Parameters<typeof inquiryAfterTool>[0]);
    expect(inquiryAfterTool(hook(last),request,first)).toEqual({isError:true,terminate:false});
    expect(inquiryBudgetExhausted(messages)).toBe(false);
    expect(inquiryPayload({tools:[{name:"analysis_answer"},{name:"metric_query"}]},messages).tools)
      .toEqual([{name:"analysis_answer"}]);
    expect(inquiryToolAdmission(messages,"metric_query")).toHaveProperty("block");
    expect(inquiryToolAdmission(messages,"analysis_answer")).toBeUndefined();
    expect(inquiryResponse({...answer,content:[{type:"text",text:"建议先核实报送期间。"}]},request,messages))
      .toMatchObject({content:[{name:"analysis_answer",arguments:{body:"建议先核实报送期间。"}}]});
    const report = vi.spyOn(request.backend,"analysisReport")
      .mockRejectedValueOnce(new BackendApiError(422,"数值错误","ANALYSIS_REPORT_NUMBER"))
      .mockResolvedValueOnce({kind:"business_report",status:"succeeded",public_answer:"系统状态",
        answer_origin:"system_status",report:{summary:"系统状态",presentation:{scope:"所查期间"}}});
    const final: unknown = await runTool(createInquiryAnswerTool(),{body:"没有数据，另有999元。"},request);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[1]![0]).toMatchObject({summary:"",run_refs:["run-current"],concise_incomplete:true});
    expect(final).toMatchObject({terminate:true,details:{partial_analysis:true,answer_origin:"system_status",
      validation_failure:"ANALYSIS_REPORT_NUMBER",fallback_reason:"corrections_exhausted"}});
    expect(JSON.stringify(final)).not.toContain("999");
    expect(inquiryBudgetExhausted([...messages,receipt("analysis_answer",error,true)])).toBe(true);
    expect(inquiryBudgetExhausted([...messages,{role:"user",content:"换个问题",timestamp:1}])).toBe(false);
  });

  function finalRevisionRequest() {
    const error = { kind: "analysis_answer", status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_NUMBER", retryable: true };
    const evidence = {
      ...source,
      inquiry_target_snapshot: { ...target, sourceQuestion: "甲机构余额", organizations: { codes: ["A"], names: ["甲机构"] } },
      evidence_items: [{ type: "fact", ref: "run-current.f1", org_code: "A", metric_code: "M", date: time.end, value: "10", unit: "元" }],
    };
    const request = requestFor([
      receipt("metric_query", evidence),
      receipt("analysis_answer", error, true),
      receipt("analysis_answer", { ...error, final_revision: true }, true),
    ]);
    request.answerEvidence = () => Promise.resolve([{ ref: "e1", evidence }]);
    return request;
  }

  it.each([false, true])("终稿重验后沿用实际交付状态，部分交付为 %s", async partial => {
    const request = finalRevisionRequest();
    const summary = "# 余额分析\n\n甲机构余额为10元。";
    const gaps = partial ? ["同期余额缺失，无法比较。"] : [];
    const report = vi.spyOn(request.backend, "analysisReport").mockResolvedValue({
      kind: "business_report", status: "succeeded", public_answer: summary, partial_analysis: partial, gaps,
      report: { summary, presentation: { document_title: "余额分析" } },
    });
    const result: unknown = await runTool(createInquiryAnswerTool(), {
      document_kind: "report", body: "# 余额分析\n\n甲机构余额为{{e1.v1}}。",
    }, request);
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0]?.[0]).toMatchObject({
      narrative_contract: "model_v1", run_refs: ["run-current"], summary: "# 余额分析\n\n甲机构余额为{{run-current.f1}}。",
    });
    expect(result).toMatchObject({ terminate: true, details: {
      status: "succeeded", public_answer: summary, partial_analysis: partial, gaps,
      report: { presentation: { document_kind: partial ? "answer" : "report" } },
    } });
  });

  it("终稿的事实来源未通过核验时不能交付成功", async () => {
    const request = finalRevisionRequest();
    const report = vi.spyOn(request.backend, "analysisReport")
      .mockRejectedValue(new BackendApiError(422, "来源失效", "ANALYSIS_REPORT_EVIDENCE"));
    const result: unknown = await runTool(createInquiryAnswerTool(), { body: "甲机构余额为{{e1.v1}}。" }, request);
    expect(report).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ terminate: false, details: { status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_EVIDENCE" } });
    expect(result).not.toHaveProperty("details.public_answer");
  });

  it("仅汇总的异常恢复保留披露边界并传递真实超时原因", async () => {
    const messages = queried(1);
    const request = requestFor(messages);
    request.inquirySummaryOnly = true;
    const report = vi.spyOn(request.backend,"analysisReport").mockResolvedValue({
      kind:"business_report", status:"succeeded", answer_origin:"system_status",public_answer:"响应中断",
      report:{summary:"响应中断",presentation:{scope:"汇总范围"}},
    });
    const result: unknown = await runTool(createPartialAnalysisTool(),{reason:"model_timeout"},request);
    expect(report.mock.calls[0]![0]).toMatchObject({summary_only:true,summary:"",concise_incomplete:true});
    expect(result).toMatchObject({details:{inquiry_summary_only:true,partial_analysis:true,fallback_reason:"model_timeout"}});
    expect(result).toHaveProperty("details.public_answer",expect.stringContaining("超时"));
    const withheld: unknown = await runTool(createPartialAnalysisTool("ANALYSIS_REPORT_SUMMARY_ONLY"),
      {reason:"corrections_exhausted"},request);
    expect(withheld).toHaveProperty("details.public_answer",expect.stringContaining("汇总范围以外"));
    expect(withheld).not.toHaveProperty("details.public_answer",expect.stringContaining("数值"));
  });

  it.each(["调查用尽", "重复覆盖拒绝"])("%s后保留本轮重新核验的部分数据，不再重交必然失败的正文", async reason => {
    const attempts = ["answer-1", "answer-2"].flatMap(id => [
      {...answer, content: [{type: "toolCall" as const, id, name: "analysis_answer", arguments: {body: "待核验"}}]},
      {...missing, toolCallId: id},
    ]);
    const messages = reason === "调查用尽" ? [...queried(), missing] : [...queried(1), ...attempts];
    const request = requestFor(messages);
    const response = inquiryResponse(answer, request, messages);
    expect(response.content).toEqual([
      {
        type: "toolCall",
        id: "inquiry-recovery-op-1",
        name: PARTIAL_ANALYSIS,
        arguments: { reason: "action_incomplete" },
      },
    ]);
    const call = response.content[0];
    if (call?.type !== "toolCall") throw new Error("缺少部分交付调用");
    expect(
      inquiryToolAdmission(messages, call.name, call.arguments, {
        operationId: request.operationId,
        toolCallId: call.id,
      }),
    ).toBeUndefined();
    expect(
      inquiryToolAdmission(messages, call.name, call.arguments, {
        operationId: request.operationId,
        toolCallId: "untrusted-call",
      }),
    ).toHaveProperty("block");
    const report = vi.spyOn(request.backend, "analysisReport").mockResolvedValue({
      kind: "business_report",
      status: "succeeded",
      public_answer: "甲机构余额为 100 元。",
      report: { summary: "甲机构余额为 100 元。", sections: [] },
      gaps: [],
    });
    try {
      const result = (await runTool(
        createPartialAnalysisTool(),
        call.arguments,
        request,
      )) as AgentToolResult<Record<string, unknown>>;
      expect(report).toHaveBeenCalledWith(
        { run_refs: ["run-current"], summary: "", sections: [], fallback: true, concise_incomplete: true },
        { signal: undefined },
      );
      expect(result).toMatchObject({
        terminate: true,
        details: {
          status: "succeeded",
          partial_analysis: true,
          fallback_reason: "action_incomplete",
        },
      });
      expect(result.details.public_answer).toContain("100 元");
      expect(result.details.target_coverage).toMatchObject({covered_org_codes: ["A"],
        missing_queries: [{org_code: "B", time}]});
      const gap = "尚未完成乙机构（2026-08-27）的查询";
      expect(result.details.public_answer).toContain(gap);
      expect(result.details).toHaveProperty("report.summary", expect.stringContaining(gap));
      expect(result.details.public_answer).not.toContain("暂无数据");
      expect(result.details.public_answer).toContain("原问题尚未完整分析");
      expect(result.details.public_answer).not.toContain("未经核验的归因");
      const delivered = [...messages, receipt(PARTIAL_ANALYSIS, result.details)];
      expect(inquiryRecoveryAvailable(delivered, request.operationId)).toBe(false);
    } finally {
      report.mockRestore();
    }
  });

  it.each(["失败", "正常查空"])("部分交付按乙机构的实际回执区分%s与未完成范围", async state => {
    const failed = state === "失败";
    const second = {
      ...source, status: failed ? "failed" : "succeeded", run_ref: "run-second", org_codes: ["B"],
      query_key: "query-B", requested_metric_codes: ["balance"], requested_metric_names: ["余额"], row_count: 0,
    };
    const messages = [...queried(1), receipt("metric_query", second, failed)];
    const request = requestFor(messages);
    if (!failed) request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: source}, {ref: "e2", evidence: second}]);
    const report = vi.spyOn(request.backend, "analysisReport").mockResolvedValue({
      kind: "business_report", status: "succeeded", public_answer: "已取得的结果见数据明细。",
      report: {summary: "已取得的结果见数据明细。", sections: []}, gaps: [],
    });
    try {
      const result: unknown = await runTool(createPartialAnalysisTool(), {reason: "action_incomplete"}, request);
      expect(result).toHaveProperty("details.target_coverage.missing_org_codes", failed ? ["B"] : []);
      if (failed) {
        expect(report.mock.calls[0]?.[0]).toMatchObject({
          run_refs: ["run-current"], planning_gaps: ["余额的查询未完成，暂无法确认这些指标的结果。"],
        });
        expect(result).toHaveProperty("details.public_answer", expect.stringContaining("尚未完成乙机构"));
        expect(JSON.stringify(result)).not.toContain("暂无数据");
      } else {
        expect(report.mock.calls[0]?.[0]).toMatchObject({run_refs: ["run-current", "run-second"]});
        expect(JSON.stringify(result)).not.toContain("尚未完成乙机构");
      }
    } finally {
      report.mockRestore();
    }
  });

  it("预算内的目标缺口仍允许定向补查", () => {
    const messages = [...queried(2), missing];
    const request = requestFor(messages);
    const query = {
      ...answer,
      content: [
        {
          type: "toolCall" as const,
          id: "fill-gap",
          name: "metric_query",
          arguments: { org_names: ["乙机构"], metric_refs: ["k1"] },
        },
      ],
    };
    expect(inquiryResponse(query, request, messages)).toEqual(query);
    expect(
      inquiryToolAdmission(messages, "metric_query", query.content[0]?.arguments),
    ).toBeUndefined();
  });

  it.each(["ANALYSIS_REPORT_REFERENCE", "ANALYSIS_REPORT_SCOPE", "ANALYSIS_FORBIDDEN"])(
    "已有%s未解决时不得借目标缺口恢复",
    (code) => {
      const messages = [
        ...queried(),
        receipt(
          "analysis_answer",
          {
            kind: "analysis_answer",
            status: "ARGUMENT_ERROR",
            error_code: code,
          },
          true,
        ),
        missing,
      ];
      const request = requestFor(messages);
      expect(inquiryResponse(answer, request, messages).content).not.toEqual([
        expect.objectContaining({ name: PARTIAL_ANALYSIS }),
      ]);
      expect(
        inquiryToolAdmission(
          messages,
          PARTIAL_ANALYSIS,
          { reason: "action_incomplete" },
          {
            operationId: request.operationId,
            toolCallId: "inquiry-recovery-op-1",
          },
        ),
      ).toHaveProperty("block");
    },
  );

  it("只有历史读取结果时不铺开旧分析；正文错误仍走原纠错通道", () => {
    const history = Array.from({ length: 16 }, () =>
      receipt("analysis_read", {
        ...source,
        execution_turn_id: "old-op",
        result_reused: true,
      }),
    );
    expect(inquiryResponse(answer, requestFor(history), [...history, missing])).toEqual(answer);
    const invalid = [
      ...queried(),
      receipt(
        "analysis_answer",
        {
          kind: "analysis_answer",
          status: "ARGUMENT_ERROR",
          error_code: "ANALYSIS_REPORT_NUMBER",
        },
        true,
      ),
    ];
    expect(inquiryResponse(answer, requestFor(invalid), invalid)).toEqual(answer);
  });

  it.each([401, 403])("部分交付仍重新鉴权，后端%s拒绝不会输出已有数值", async (status) => {
    const messages = [...queried(), missing];
    const request = requestFor(messages);
    const response = inquiryResponse(answer, request, messages);
    const call = response.content[0];
    expect(call).toMatchObject({ type: "toolCall", name: PARTIAL_ANALYSIS });
    if (call?.type !== "toolCall") throw new Error("缺少部分交付调用");
    const report = vi
      .spyOn(request.backend, "analysisReport")
      .mockRejectedValue(new BackendApiError(status, "无权读取该结果", "ANALYSIS_FORBIDDEN"));
    try {
      await expect(
        runTool(createPartialAnalysisTool(), call.arguments, request),
      ).rejects.toMatchObject({
        status,
        code: "ANALYSIS_FORBIDDEN",
      });
    } finally {
      report.mockRestore();
    }
  });
});
