import { expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { currentTurnEvidence } from "../src/answerEvidence.js";
import { BackendApiError, type BackendClient } from "../src/backendClient.js";
import { createAskMetricTools } from "../src/tools/index.js";
import { createInquiryReportPreview, createInquiryReportTool } from "../src/inquiry/reportTool.js";
import { MAX_INVESTIGATION_CALLS } from "../src/inquiry/limits.js";
import { inquiryPayload } from "../src/inquiry/runtime.js";
import { projectInquiryMessages } from "../src/inquiry/view.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";

const cohort = createAskMetricTools().find((t) => t.name === "analysis_cohort")!;
const day = "2026-07-31";
function batch(id: string, op = "t"): AgentMessage[] {
  const view = { kind: "analysis_cohort", set_id: id, matched_count: 0, rows: [], has_more: false };
  return [
    {
      role: "assistant",
      timestamp: 1,
      api: "openai-completions",
      provider: "test",
      model: "test",
      content: [
        { type: "toolCall", name: cohort.name, id, arguments: { sources: ["e1"], offset: 1 } },
      ],
      stopReason: "toolUse",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
    {
      role: "toolResult",
      toolCallId: id,
      toolName: cohort.name,
      timestamp: 2,
      isError: false,
      details: {
        kind: "cohort_result",
        status: "succeeded",
        execution_turn_id: op,
        hidden: "内部计划",
      },
      content: [{ type: "text", text: JSON.stringify(view) }],
    },
  ];
}

it("连续调用仅合并模型发送副本，保留不同结果、来源、零命中与最新调用配对", () => {
  const original = [...batch("c1"), ...batch("c2"), ...batch("c3")];
  const last = original.at(-1);
  if (last?.role !== "toolResult") throw new Error();
  last.content = [
    {
      type: "text",
      text: JSON.stringify({
        kind: "analysis_cohort",
        set_id: "c3",
        matched_count: 2,
        rows: [{ ref: "c3.r2", text: "甲行" }],
        has_more: false,
      }),
    },
  ];
  const before = structuredClone(original);
  const projected = projectInquiryMessages(original);
  expect(original).toEqual(before);
  expect(projected).toHaveLength(2);
  expect(projected[0]).toEqual(original[4]);
  const tail = projected[1];
  if (tail?.role !== "toolResult" || tail.content[0]?.type !== "text") throw new Error();
  expect(tail.toolCallId).toBe("c3");
  expect(tail.content[0].text).not.toContain("内部计划");
  expect(JSON.parse(tail.content[0].text)).toMatchObject({
    results: [
      { set_id: "c1", matched_count: 0, request: { sources: ["e1"] } },
      { set_id: "c2", matched_count: 0 },
      { set_id: "c3", request: { offset: 1 }, rows: [{ ref: "c3.r2", text: "甲行" }] },
    ],
  });
});

it("同名指标分次筛选后保留各自的编码、派生定义、日期和筛选规则", () => {
  const messages = [...batch("c1"), ...batch("c2"), ...batch("c3")];
  const inputs = ["P", "B"].map((metric, index) => {
    const m = messages[index * 2];
    if (m?.role !== "assistant" || m.content[0]?.type !== "toolCall") throw new Error();
    const args = {
      sources: ["e1"],
      day,
      metrics: [metric],
      ratios: [{ numerator: metric, denominator: "D" }],
      criteria: [{ metric, basis: "zero", operator: "gt" }],
      min_pass: 1,
      group_by: "ratio1",
    };
    m.content[0].arguments = args;
    return args;
  });
  const tail = projectInquiryMessages(messages).at(-1);
  if (tail?.role !== "toolResult" || tail.content[0]?.type !== "text") throw new Error();
  expect(JSON.parse(tail.content[0].text)).toMatchObject({
    results: [{ request: inputs[0] }, { request: inputs[1] }, { set_id: "c3" }],
  });
});

it("不跨轮、错误、补查或错配的工具回执合并", () => {
  const failed = batch("c2");
  const tail = failed[1];
  if (tail?.role !== "toolResult") throw new Error();
  const variants: AgentMessage[][] = [
    batch("c2", "other"),
    [receipt("metric_query", {})],
    [{ role: "user", content: "换一批", timestamp: 2 }],
    [failed[0]!, { ...tail, isError: true }],
    [failed[0]!, { ...tail, toolCallId: "other" }],
  ];
  for (const between of variants) {
    const messages = [...batch("c1"), ...between, ...batch("c3")];
    expect(projectInquiryMessages(messages)).toEqual(messages);
  }
});
function receipt(toolName: string, details: unknown): AgentMessage {
  return {
    role: "toolResult",
    toolName,
    toolCallId: "id",
    content: [],
    timestamp: 1,
    isError: false,
    details,
  };
}

function fixture() {
  const source = {
    kind: "analysis_evidence",
    status: "succeeded",
    run_ref: "r1",
    result_reused: true,
    org_codes: ["A", "B"],
    metric_descriptors: [{ name: "资产", code: "M", binding_ref: "signed" }],
    evidence_items: [
      { type: "fact", ref: "a.f1", metric_code: "M", value: "123", date: day, org_code: "A" },
      { type: "fact", ref: "a.f2", metric_code: "M", value: "345", date: day, org_code: "B" },
    ],
  };
  const messages: AgentMessage[] = [receipt("analysis_read", source)];
  const analysisCohort = vi.fn((input: { plans: Array<{ set_id: string }> }) => {
    const set_id = input.plans.at(-1)!.set_id;
    return Promise.resolve({
      kind: "analysis_cohort",
      status: "succeeded",
      day,
      set_id,
      fingerprint: "f".repeat(64),
      summary: "两家选出一家",
      population_count: 2,
      pool_count: 2,
      comparable_count: 2,
      excluded_missing_count: 0,
      matched_count: 1,
      has_more: false,
      statistics: [],
      groups: [],
      rows: [{ ref: set_id + ".r1", text: "甲行", rank_context: "本次可比2家：资产第1小" }],
    });
  });
  const analysisReport = vi.fn<(input: unknown) => Promise<unknown>>().mockResolvedValue({
    kind: "business_report",
    status: "succeeded",
    public_answer: "甲行",
    report: {
      summary: "甲行",
      sections: [],
      body_evidence: [{ paragraph: 1, evidence_refs: ["a.f1"] }],
    },
  });
  const bridge = new MemoryCommandBridge();
  bridge.conversationId = "conversation";
  const request = testRequestContext(
    { analysisCohort, analysisReport } as unknown as BackendClient,
    bridge,
    {
      answerEvidence: () => Promise.resolve(currentTurnEvidence(messages)),
      turnMessages: () => Promise.resolve(messages),
    },
  );
  async function select(extra: Record<string, unknown> = {}) {
    const result = (await runTool(
      cohort,
      {
        sources: ["e1"],
        criteria: [{ metric: "资产", basis: "median", operator: "lt" }],
        ...extra,
      },
      request,
    )) as { details: unknown; isError?: boolean };
    messages.push(receipt(cohort.name, result.details));
    return result;
  }
  return { messages, request, source, analysisCohort, analysisReport, select };
}

it.each([true, false])("名次信息随明细一并投影，汇总模式 %s", async only => {
  const { request, select } = fixture();
  request.inquirySummaryOnly = only;
  const result = await select();
  expect(JSON.stringify(result).includes("本次可比2家")).toBe(!only);
  expect(JSON.stringify(result).includes("c1.r1")).toBe(!only);
});

it("仅已有多机构观测才向模型提供集合工具", () => {
  const { messages, source } = fixture();
  const payload = { tools: [{ name: cohort.name }] };
  expect(inquiryPayload(payload, []).tools).toHaveLength(0);
  expect(inquiryPayload(payload, messages).tools).toHaveLength(1);
  source.org_codes = ["A"];
  expect(inquiryPayload(payload, messages).tools).toHaveLength(0);
});

it("给作答模型的集合引用说明仅在有成功回执时出现，保留普通指标引用说明", async () => {
  const { messages, select } = fixture();
  const payload = { tools: [createInquiryReportTool()] };
  function description() {
    const { tools } = inquiryPayload(payload, messages);
    const sent = tools as Array<{ parameters: { properties: { body: { description: string } } } }>;
    return sent[0]!.parameters.properties.body.description;
  }
  const basic = description();
  expect(basic).not.toContain("{{c1.s1}}");
  await select();
  expect(description()).toContain("{{c1.s1}}");
  expect(description()).toContain(basic);
});

it("重复筛选复用原回执并保留探索能力，预算用尽后保留作答", async () => {
  const { messages, select, analysisCohort, request } = fixture();
  await select();
  await select({ limit: 1 });
  await select({ criteria: [{ metric: "资产", basis: "median", operator: "gt" }] });
  expect(analysisCohort).toHaveBeenCalledTimes(3);
  const payload = {
    tools: [{ name: cohort.name }, { name: "analysis_answer" }, { name: "metric_query" }],
  };
  expect(inquiryPayload(payload, messages).tools).toHaveLength(3);
  expect(await select()).toMatchObject({ details: { kind: "cohort_reuse", set_id: "c1" } });
  expect(analysisCohort).toHaveBeenCalledTimes(3);
  expect(inquiryPayload(payload, messages, false, "native", request).tools).toMatchObject(payload.tools);
  await select({ limit: 2 });
  expect(analysisCohort).toHaveBeenCalledTimes(4);
  while (messages.length < MAX_INVESTIGATION_CALLS) await select();
  expect(inquiryPayload(payload, messages, false, "native", request).tools).toMatchObject([
    { name: "analysis_answer" },
  ]);
});

it("历史回读的自然正文无需内联引用，预览和交付都带上实际集合与来源", async () => {
  const { request, analysisReport, select } = fixture();
  await select();
  const body = "这2家中有1家入选。建议关注利率上浮5%的情景。";
  analysisReport.mockResolvedValueOnce({
    kind: "analysis_report_preview", status: "succeeded", preview_text: body,
  });
  await createInquiryReportPreview()(body, request);
  await runTool(createInquiryReportTool(), { body, charts: [] }, request);
  expect(analysisReport).toHaveBeenCalledTimes(2);
  for (const [payload] of analysisReport.mock.calls) {
    expect(payload).toMatchObject({
      summary: body,
      narrative_contract: "analysis_v1",
      run_refs: ["r1"],
      context_run_refs: ["r1"],
      focus_refs: ["c1"],
      cohorts: { plans: [{ set_id: "c1" }], fingerprints: { c1: "f".repeat(64) } },
    });
  }
});

it("普通事实引用不丢失同源集合，附图的历史焦点同时保留集合与图表事实", async () => {
  const { request, analysisReport, select } = fixture();
  await select();
  const body = "建议按5%做情景测算。实际值为{{e1.v1}}。";
  analysisReport.mockResolvedValueOnce({
    kind: "analysis_report_preview", status: "succeeded", preview_text: "建议按5%做情景测算。实际值为123。",
  });
  await createInquiryReportPreview()(body, request);
  await runTool(createInquiryReportTool(), {body: "建议按5%做情景测算。",
    charts: [{ type: "bar", evidence_refs: ["e1.v1", "e1.v2"] }]}, request);
  expect(analysisReport.mock.calls[0]?.[0]).toMatchObject({
    narrative_contract: "analysis_v1", focus_refs: ["a.f1", "c1"],
  });
  expect(analysisReport.mock.calls[1]?.[0]).toMatchObject({
    narrative_contract: "analysis_v1", focus_refs: ["c1", "a.f1", "a.f2"],
  });
});

it.each([false, true])("联合分析只引用首批事实时保留其他主查询，避免扩入未选历史（历史 %s）", async historical => {
  const { messages, source, request, analysisReport, select } = fixture();
  const fresh = {...source, execution_turn_id: request.operationId, result_reused: false};
  const second = {...(historical ? source : fresh), run_ref: "r2",
    evidence_items: source.evidence_items.map(atom => ({...atom, ref: "b." + atom.ref}))};
  messages.splice(0, 1, receipt("metric_query", fresh), receipt(historical ? "analysis_read" : "metric_query", second));
  await select({sources: ["e1", "e2"]});
  await runTool(createInquiryReportTool(), {body: "建议按5%做情景测算。{{e1.v1}}"}, request);
  const payload = analysisReport.mock.calls[0]?.[0];
  expect(payload).toMatchObject({
    narrative_contract: historical ? "model_v1" : "analysis_v1",
    run_refs: historical ? ["r1"] : ["r1", "r2"],
  });
  if (historical) expect(payload).not.toHaveProperty("cohorts");
  else expect(payload).toMatchObject({cohorts: {plans: [{set_id: "c1", run_refs: ["r1", "r2"]}]}});
});

it.each(["semantic_results", "inquiry_query_reuse"])("主题复用与组合按实际运行关联 %s", async kind => {
  const { messages, source, request, analysisReport } = fixture();
  const current = {...source, execution_turn_id: request.operationId, result_reused: false};
  messages.splice(0, 1, receipt("metric_query", current));
  const body = "建议按5%做情景测算。";
  const topic = (run_ref: string) => receipt("topic_query", {
    kind, status: "succeeded", topic_execution: {completed: true},
    ...(kind === "semantic_results" ? {results: [{...current, run_ref}]} : {run_ref}),
  });
  messages.push(topic("r1"));
  await runTool(createInquiryReportTool(), {body}, request);
  expect(analysisReport.mock.calls[0]?.[0]).toMatchObject({
    narrative_contract: "analysis_v1", summary: body, run_refs: ["r1"],
  });
  messages.pop();
  messages.push(receipt("topic_query", {kind, status: "succeeded",
    topic_execution: {completed: true}, run_ref: "unrelated", results: []}));
  await runTool(createInquiryReportTool(), {body: "{{e1.v1}}"}, request);
  expect(analysisReport.mock.calls[1]?.[0]).toMatchObject({ narrative_contract: "model_v1" });
});

it("零命中不能因为重复尝试变成新集合", async () => {
  const { select, analysisCohort } = fixture();
  analysisCohort.mockResolvedValueOnce({
    kind: "analysis_cohort",
    status: "succeeded",
    set_id: "c1",
    fingerprint: "a".repeat(64),
    day,
    summary: "零命中",
    population_count: 2,
    pool_count: 2,
    comparable_count: 2,
    excluded_missing_count: 0,
    matched_count: 0,
    has_more: false,
    statistics: [],
    groups: [],
    rows: [],
  });
  await select();
  expect(await select()).toMatchObject({ details: { kind: "cohort_reuse", refs: ["c1"] } });
  expect(analysisCohort).toHaveBeenCalledTimes(1);
});

it("后续筛选继承完整集合；只读回查的正文携带所有上游计划，回执不提供可伪造的名单", async () => {
  const { request, analysisCohort, analysisReport, select } = fixture();
  expect(await select()).toMatchObject({
    details: { status: "succeeded", plan: { set_id: "c1" } },
  });
  expect(await select({ parents: ["c1"] })).toMatchObject({
    details: { status: "succeeded", plan: { set_id: "c2" } },
  });
  expect(analysisCohort.mock.calls[1]?.[0]).toMatchObject({
    conversation_id: "conversation",
    plans: [
      { set_id: "c1", run_refs: ["r1"] },
      { set_id: "c2", parents: ["c1"] },
    ],
  });
  await runTool(createInquiryReportTool(), { body: "{{c2}} {{c2.r1}}", charts: [] }, request);
  expect(analysisReport.mock.calls[0]?.[0]).toMatchObject({
    run_refs: ["r1"],
    context_run_refs: ["r1"],
    focus_refs: ["c2", "c2.r1"],
    cohorts: {
      plans: [{ set_id: "c1" }, { set_id: "c2" }],
      fingerprints: { c1: "f".repeat(64), c2: "f".repeat(64) },
    },
  });
});

it("换轮后旧集合和未知行不能绕过重新授权", async () => {
  const { select, request, messages, source, analysisReport, analysisCohort } = fixture();
  await select();
  expect(await runTool(createInquiryReportTool(), { body: "{{c1.r50}}" }, request)).toMatchObject({
    terminate: false,
    correction: { code: "ANALYSIS_REPORT_REFERENCE", action: "revise_answer" },
  });
  messages.push(
    { role: "user", content: "再筛一次", timestamp: 2 },
    receipt("analysis_read", source),
  );
  expect(await select({ parents: ["c1"] })).toMatchObject({ isError: true });
  expect(analysisCohort).toHaveBeenCalledTimes(1);
  expect(analysisReport).not.toHaveBeenCalled();
});

it("保留权限错误，异常回执与正常零命中区分", async () => {
  const { analysisCohort, select } = fixture();
  analysisCohort.mockRejectedValueOnce(new BackendApiError(403, "禁止", "DENIED"));
  await expect(select()).rejects.toMatchObject({ status: 403 });
  analysisCohort.mockResolvedValueOnce({} as never);
  expect(await select()).toMatchObject({
    isError: true,
    details: { error_code: "COHORT_UNAVAILABLE" },
  });
});
