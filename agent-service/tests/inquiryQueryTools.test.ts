import { observeRoundExecution, RoundExecution } from "../src/roundExecution.js";
import { expandableDrillParents } from "../src/inquiry/attributionQuery.js";
import { inquiryTargetReference } from "../src/inquiry/targetContext.js";
import { historySources } from "../src/historySources.js";
import * as comparisonHistory from "../src/inquiry/comparisonConclusions.js";
import { describe, expect, it, vi } from "vitest";
import { validateToolArguments } from "@earendil-works/pi-ai";
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type AgentMessage,
} from "@earendil-works/pi-agent-core";
import {
  BackendApiError,
  type AvailabilityRequest,
  type AvailabilityResult,
  type BackendClient,
} from "../src/backendClient.js";
import { businessEvidences, currentTurnEvidence } from "../src/answerEvidence.js";
import type { AnalysisPlan } from "../src/analysis/contracts.js";
import { loadTurnBusinessKnowledge } from "../src/businessKnowledgeContext.js";
import { createInquiryReportPreview, createInquiryReportTool, executeInquiryReport } from "../src/inquiry/reportTool.js";
import { createInquiryKnowledgeTool } from "../src/inquiry/knowledgeTool.js";
import type { FieldResolution } from "../src/business-context/types.js";
import { createInquiryQueryTools, type InquiryEvidence } from "../src/inquiry/queryTools.js";
import { createTopicQueryTool } from "../src/inquiry/topics/tool.js";
import { testLoanPlan, testPlanMetrics } from "./topicPlanFixture.js";
import { inquiryPayload, inquiryResponse, inquiryToolAdmission, normalizeInquiryArguments } from "../src/inquiry/runtime.js";
import { CONVERSATION_REPLY } from "../src/tools/turnContract.js";
import { projectInquiryMessages } from "../src/inquiry/view.js";
import { admitInquiryInput, type InquiryAcceptedTarget } from "../src/inquiry/admission.js";
import { prepareInquiryHistory } from "../src/inquiry/history.js";
import { sourceConditions } from "../src/inquiry/sourceConditions.js";
import { currentInquiryAnswerIntent, currentInquiryAttributionRequest, inquiryDeliveryScope, inquiryTargetCoverage, readInquiryTargetSnapshot } from "../src/inquiry/target.js";
import { businessDate } from "../src/business-context/resolvers.js";
import { planFilterCriteria } from "../src/inquiry/filterCriteria.js";
import { attributionFacts, createPartialAnalysisTool, inquiryBatchGaps, inquirySourceGaps } from "../src/tools/partialAnalysis.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";

const descriptor = { code: "M1", name: "测试余额", unit: "元", binding_ref: "signed:M1" };
interface InquiryToolTestResult {
  content: [{ type: "text"; text: string }];
  details: Record<string, unknown>;
  isError?: boolean;
  terminate?: boolean;
}
function evidence(overrides: Record<string, unknown> = {}) {
  return {
    kind: "analysis_evidence",
    status: "succeeded",
    run_ref: "analysis:one",
    scope_id: "op-1",
    conversation_id: "conv-1",
    analysis_date: "2026-08-27",
    org_codes: ["3200"],
    rows: [],
    metric_descriptors: [descriptor],
    evidence_items: [
      {
        ref: "fact-1",
        type: "fact",
        metric_code: "M1",
        org_code: "3200",
        date: "2026-08-27",
        unit: "元",
        value: "100",
        display: "100元",
      },
    ],
    facts: [],
    observations: [],
    gaps: [],
    plan: { objective: "查值", requirements: [], steps: [], scope_notice: "本机构" },
    ...overrides,
  };
}
function fixture(initial: AgentMessage[] = []) {
  const resolveDate = vi.fn((): Promise<FieldResolution> =>
    Promise.resolve({ status: "resolved", value: { start: "2026-07-31", end: "2026-07-31" } }),
  );
  const resolveOrganizations = vi.fn((values: string[]): Promise<FieldResolution> =>
    Promise.resolve({
      status: "resolved",
      value: {
        codes: values.map((value) => (value === "测试分行" ? "3201" : value)),
        names: values,
      },
    }),
  );
  const backend = {
    searchBusinessKnowledge: vi.fn<BackendClient["searchBusinessKnowledge"]>().mockResolvedValue({
      revision: "a".repeat(64), entries: [],
    }),
    analysisCatalog: vi
      .fn<BackendClient["analysisCatalog"]>()
      .mockResolvedValue({ items: [descriptor], total: 1, page: 1, page_size: 12 }),
    analysisMethods: vi.fn(() => Promise.resolve({ methods: [] })),
    analysisExecute: vi
      .fn<
        (
          payload: Record<string, unknown>,
          key: string,
          options?: unknown,
        ) => Promise<ReturnType<typeof evidence>>
      >()
      .mockResolvedValue(evidence()),
    analysisEvidence: vi
      .fn<
        (
          runRef: string,
          conversationId: string,
          options?: unknown,
        ) => Promise<ReturnType<typeof evidence>>
      >()
      .mockResolvedValue(evidence()),
    dataAvailability: vi.fn((spec: AvailabilityRequest): Promise<AvailabilityResult> =>
      Promise.resolve({
        status: "succeeded",
        request: spec,
        mode: "dates",
        metric_count: 1,
        org_count: spec.org_codes.length,
        org_names: ["测试机构"],
        metric_names: ["测试余额"],
        groups: [
          {
            date_count: 2,
            earliest: "2026-04-28",
            latest: "2026-04-29",
            dates: ["2026-04-29"],
            has_more: true,
          },
        ],
        page: spec.page ?? 1,
        page_size: spec.page_size ?? 12,
        has_more: true,
        notice: "有记录不代表数值有效。",
      }),
    ),
    createAgentQueryContext: vi.fn(() => Promise.resolve({ conversation_id: "conv-1" })),
    resolveBusinessField: vi.fn<BackendClient["resolveBusinessField"]>((entity, values): Promise<FieldResolution> =>
      entity === "organization" ? resolveOrganizations(values) : resolveDate(),
    ),
    resolveOrganizationScope: vi.fn(() =>
      Promise.resolve({
        status: "resolved",
        value: {
          codes: ["3200", "3201"],
          names: ["测试机构", "测试分行"],
          scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
          scope_fingerprint: "scope-token",
        },
      }),
    ),
  };
  const messages = [...initial];
  const bridge = new MemoryCommandBridge();
  const request = testRequestContext(backend as unknown as BackendClient, bridge, {
    originalMessage: "查询测试余额和测试利润",
    turnMessages: () => Promise.resolve(messages),
    answerEvidence: () => Promise.resolve(currentTurnEvidence(messages)),
  });
  const tools = createInquiryQueryTools();
  const call = async (name: string, input: unknown) => {
    const result = (await runTool(
      tools.find((tool) => tool.name === name)!,
      input,
      request,
    )) as InquiryToolTestResult;
    messages.push({
      role: "toolResult",
      toolName: name,
      toolCallId: `call-${messages.length}`,
      content: result.content,
      details: result.details,
      isError: result.isError ?? false,
      timestamp: 0,
    });
    return result;
  };
  return { backend, request, bridge, messages, call, resolveDate, resolveOrganizations };
}
const query = {
  purpose: "读取余额",
  metric_refs: ["k1"],
  scope: "named",
  org_names: ["3200"],
  method: "observe",
};

it("上一轮目录仅在显式重读后重新绑定，不能污染本轮分析候选", async () => {
  const previous = fixture();
  previous.backend.analysisCatalog.mockResolvedValueOnce({items:[
    {...descriptor, name:"其他字段", code:"OLD", binding_ref:"old-binding"}],total:1,page:1,page_size:12});
  await previous.call("metric_search",{keywords:["其他"]});
  const next = fixture([...previous.messages, {role:"user",content:"查本期",timestamp:2}]);
  const result = await next.call("metric_search",{keywords:["余额"]});
  expect(result.isError).not.toBe(true);
  expect(result.details.binding_map).not.toHaveProperty("code:OLD");
  expect(result.details.candidate_map).not.toContainEqual(expect.objectContaining({code:"OLD"}));
  expect(result.details.binding_map).toHaveProperty("code:M1");
});

describe("同批核实名称、编码和引用", () => {
  const bind = () => {
    const f = fixture();
    const analysisBindMetrics = vi.fn((terms: string[]) => Promise.resolve({
      items: [descriptor],
      term_matches: terms.map(term => term === "测试余额"
        ? {term, code: descriptor.code} : {term, candidates: [{code: "M2"}, {code: "M3"}]}),
    }));
    Object.assign(f.backend, {analysisBindMetrics});
    return {...f, analysisBindMetrics};
  };
  it("只执行唯一项，歧义项有候选且未交付，旧引用仍可复用", async () => {
    const f = bind();
    f.backend.analysisExecute.mockImplementationOnce(payload => Promise.resolve(evidence({plan: payload.plan, complete: true})));
    const first = await f.call("metric_query", {...query, date:"latest", metric_refs: ["测试余额", "多口径"]});
    expect(f.analysisBindMetrics).toHaveBeenCalledTimes(1);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[{metric_refs:[descriptor.binding_ref]}]}});
    expect(first.details).toMatchObject({complete:false, unresolved_metrics:[{term:"多口径", candidates:[{code:"M2"},{code:"M3"}]}]});
    expect(JSON.parse(first.content[0].text)).toHaveProperty("unresolved_metrics.length", 1);
    expect(JSON.stringify(first.content)).not.toContain(descriptor.binding_ref);
    expect(inquiryBatchGaps(f.messages, f.request.operationId)).toHaveLength(1);
    await f.call("metric_query", {...query, date:"latest", metric_refs: ["多口径", "M1"]});
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    expect(inquiryBatchGaps(f.messages, f.request.operationId)).toHaveLength(1);
    const second = {...descriptor, code:"M2", name:"测试利润", binding_ref:"signed:M2"};
    f.analysisBindMetrics.mockResolvedValueOnce({items:[second], term_matches:[{term:"M2", code:"M2"}]});
    f.backend.analysisExecute.mockResolvedValueOnce(evidence({run_ref:"analysis:two", metric_descriptors:[second]}));
    const resolved = await f.call("metric_query", {...query, date:"latest", metric_refs: ["M1", "M2"]});
    expect(resolved.details.code).toBeUndefined();
    expect(f.backend.analysisExecute.mock.calls[1]?.[0]).toMatchObject({plan:{steps:[{metric_refs:[second.binding_ref]}]}});
    expect(inquiryBatchGaps(f.messages, f.request.operationId)).toEqual([]);
  });
  it("独立补查不关闭主目标歧义，明确按同一目标复用一项才算补齐", async () => {
    const f = bind();
    const ask = {...query, date:"latest"};
    const second = {...descriptor, code:"M2", name:"测试利润", binding_ref:"signed:M2"};
    f.backend.analysisExecute.mockImplementation(payload => Promise.resolve(evidence({
      plan:payload.plan, complete:true, run_ref:"analysis:" + f.messages.length,
      metric_descriptors:(payload.plan as AnalysisPlan).steps[0]?.metric_refs.includes("signed:M2") ? [second] : [descriptor],
    })));
    await f.call("metric_query",{...ask,metric_refs:["测试余额","多口径"]});
    f.analysisBindMetrics.mockResolvedValueOnce({items:[second], term_matches:[{term:"M2", code:"M2"}]});
    await f.call("metric_query",{...ask,metric_refs:["M2"],independent:true});
    expect(inquiryBatchGaps(f.messages, f.request.operationId)).toHaveLength(1);
    const same = await f.call("metric_query",{...ask,metric_refs:["M2"]});
    expect(same.details).toMatchObject({kind:"inquiry_query_reuse",requested_metric_codes:["M2"]});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
    expect(inquiryBatchGaps(f.messages, f.request.operationId)).toEqual([]);
  });
  it("歧义不能缩小共同日期集合或排序范围", async () => {
    for (const settings of [{method:"ranking", top_n:1}, {method:"compare", comparisons:["mom"]}]) {
      const f = bind();
      const result = await f.call("metric_query", {...query, ...settings, metric_refs:["测试余额","多口径"]});
      expect(result.details).toMatchObject({code:"ANALYSIS_BINDING_INVALID"});
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    }
  });
  it("正式名称和编码指向同一已查证据", async () => {
    const f = bind();
    await f.call("metric_query", {...query, metric_refs:["测试余额"]});
    const result = await f.call("metric_query", {...query, metric_refs:[descriptor.code]});
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    expect(result.details).toMatchObject({reused:true});
  });
});

describe("旧卡片补充交付要求", () => {
  const day = "2026-08-27";
  const codes = ["3200", "3201"];
  const names = ["甲行", "乙行"];
  const base = {...descriptor, value_basis: "当日数"};
  const delta = {...descriptor, code: "D", name: "余额较上月", binding_ref: "signed:D",
    base_metric_code: "M1", value_basis: "较上月", comparison_period: "mom"};
  const growth = {...delta, code: "R", name: "余额较上月增幅", binding_ref: "signed:R",
    value_basis: "较上月增幅", unit: "%", value_encoding: "ratio"};
  const card = {purpose: "核实取值", target_ref: "card", metric_refs: ["M1"], method: "observe"};
  const order = {metric_code: "M1", relation: "order"};
  const published = {metric_code: "M1", comparisons: ["mom"], comparison_role: "difference",
    comparison_basis: "published"};
  const change = (goal: object) => ({mode: "update", base_ref: "card", required_metrics: [goal]});
  async function confirmed(metric = base, reverse = false, question = "核实两家机构") {
    const f = fixture();
    const orgs = reverse ? [...codes].reverse() : codes;
    const admission = await admitInquiryInput({
      clarification_target: {task_id: "card", version: 2, clarification_id: "pick"},
      selected_answers: {set: {metrics: [{code: metric.code}]}},
    }, {
      actorId: "actor", sessionId: "session", operationId: f.request.operationId,
      taskPublicationProof: ref => Promise.resolve(ref.task_id === "card"),
      getTask: () => Promise.resolve({task_id: "card", version: 2, conversation_id: "conv-1",
        status: "WAITING_USER", resolved_question: question,
        clarification: {id: "pick", fields: [{type: "metric"}], understood: {orgs: names, time: day}}}),
      resolveMetric: () => Promise.resolve({status: "resolved", value: {codes: [metric.code], names: [metric.name]}}),
      resolveOrganization: () => Promise.resolve({status: "resolved", value: {codes: orgs,
        names: reverse ? [...names].reverse() : names}}),
      resolveDate: () => Promise.resolve({status: "resolved", value: {start: day, end: day}}),
    });
    if (!admission || admission.targets[0]?.pending.length !== 0) throw Error("card");
    f.request.inquiryAdmission = admission;
    f.request.executionFlow = "inquiry_v1";
    const bind = vi.fn<BackendClient["analysisBindMetrics"]>().mockResolvedValue({
      items: [metric], comparison_items: [delta], growth_rate_items: [growth],
    });
    f.request.backend.analysisBindMetrics = bind;
    f.backend.analysisExecute.mockImplementation(payload => {
      const plan = payload.plan as AnalysisPlan;
      const selected = [base, delta, growth].filter(item =>
        plan.steps.some(step => step.metric_refs.includes(item.binding_ref)));
      const atoms = selected.flatMap((item, metricIndex) => orgs.map((org_code, i) => ({
        ...evidence().evidence_items[0], ref: item.code + i, metric_code: item.code,
        metric_name: item.name, org_code, org_name: names[codes.indexOf(org_code)], date: payload.start,
        fact_id: "fact:values:" + (metricIndex * orgs.length + i) + ":metric_value",
      })));
      return Promise.resolve(evidence({plan, org_codes: orgs, org_names: orgs.map(code => names[codes.indexOf(code)]),
        metric_descriptors: selected, execution_mode: "inquiry", actual_dates: [payload.start],
        tasks: [{task_id: "values", result_id: "observed", status: "succeeded"}],
        evidence_items: atoms, rows: atoms.map(item => ({stat_date:item.date, org_code:item.org_code,
          metric_code:item.metric_code, metric_value:item.display, fact_id:item.fact_id})),
      }));
    });
    return {...f, bind, admission, orgs};
  }
  async function reports(f: Awaited<ReturnType<typeof confirmed>>, checkNoGaps = false) {
    const resumed = fixture(f.messages);
    resumed.request.executionFlow = "inquiry_v1";
    resumed.request.inquiryAdmission = structuredClone(f.admission);
    if (f.request.timeOverride) resumed.request.timeOverride = f.request.timeOverride;
    const report = vi.fn<BackendClient["analysisReport"]>().mockImplementation(payload => Promise.resolve(
      payload.preview ? {kind: "analysis_report_preview", status: "succeeded", preview_text: "取值"}
        : {kind: "business_report", status: "succeeded", public_answer: "取值",
          report: {summary: "取值", body_evidence: [{paragraph: 1, evidence_refs: ["M10", "M11"]}] }}));
    resumed.request.backend.analysisReport = report;
    const selected = currentTurnEvidence(f.messages).find(item => item.evidence.kind === "analysis_evidence");
    if (!selected) throw Error("evidence");
    const body = "{{" + selected.ref + ".v1}}，{{" + selected.ref + ".v2}}。";
    await createInquiryReportPreview()(body, resumed.request);
    await executeInquiryReport({body, charts: []}, resumed.request);
    await executeInquiryReport({body, charts: []}, resumed.request, undefined, true);
    await runTool(createPartialAnalysisTool(), {reason: "model_timeout"}, resumed.request);
    expect(report.mock.calls.map(([payload]) => [!!payload.preview, !!payload.fallback]))
      .toEqual([[true,false],[false,false],[false,true],[false,true]]);
    if (checkNoGaps)
      for (const [payload] of report.mock.calls) expect(payload.planning_gaps ?? []).toEqual([]);
    return report.mock.calls.map(([payload]) => payload.required_observations);
  }

  it.each([true, false])("澄清后纯文字要求随本轮目标保留，不改比较要求 %s", async compare => {
    const f = await confirmed();
    const result = await f.call("metric_query", {...card, target_change: {
      ...change(compare ? order : {metric_code:"M1"}), chart_preference:"none"}});
    expect(result.isError).not.toBe(true);
    const intent = currentInquiryAnswerIntent(f.messages, f.request.operationId, f.admission);
    expect(intent.chartPreference).toBe("none");
    expect(intent.attributionRequest).toBeUndefined();
    for (const required of await reports(f))
      expect(required).toEqual([{...(compare ? order : {metric_code:"M1"}),org_codes:codes,dates:[day]}]);
  });

  it.each([true, false])("澄清后解释原问题，保留比较 %s", async compare => {
    const question = compare ? "两家余额与上月相比如何，为什么" : "两家余额为什么有差异";
    const f = await confirmed(base, false, question);
    f.request.originalMessage = "选第一项";
    const args = {...card, target_change: {...change(compare ? published : {metric_code:"M1"}),
      attribution_request:true}};
    expect(inquiryToolAdmission(f.messages, "metric_query", args)).toBeUndefined();
    const result = await f.call("metric_query", args);
    expect(result.details).toMatchObject({inquiry_attribution_request:question,
      inquiry_attribution_goal:"cause"});
    const report = vi.fn<BackendClient["analysisReport"]>().mockImplementation(payload => Promise.resolve(
      payload.preview ? {kind:"analysis_report_preview",status:"succeeded",preview_text:"取值"}
        : {kind:"business_report",status:"succeeded",public_answer:"取值",report:{summary:"取值"}}));
    f.request.backend.analysisReport = report;
    const body = "{{e1.v1}}，{{e1.v2}}。";
    await createInquiryReportPreview()(body, f.request);
    await executeInquiryReport({diagnosis:body, charts:[]}, f.request);
    await executeInquiryReport({body, charts:[]}, f.request, undefined, true);
    await runTool(createPartialAnalysisTool(), {reason:"model_timeout"}, f.request);
    expect(report).toHaveBeenCalledTimes(4);
    for (const [payload] of report.mock.calls) {
      expect(payload.attribution_goal).toBe("cause");
      expect(payload.required_observations).toContainEqual({metric_code:"M1",org_codes:codes,dates:[day]});
      if (compare) expect(payload.required_observations).toContainEqual({...published,org_codes:codes,dates:[day]});
      if (!payload.fallback && compare) expect(payload.attribution_refs).toEqual(["D0","D1"]);
    }
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
  });
  it("卡片归因不能改变机构或借用历史及其他问句", async () => {
    const f = await confirmed();
    for (const override of [
      {attribution_refs:["earlier"]}, {attribution_request:"其他会话的要求"},
      {organizations:{mode:"replace",scope:"named",names:["甲行"]}},
    ]) {
      const result = await f.call("metric_query", {...card,target_change:{
        ...change(published),attribution_request:true,...override}});
      expect(result.isError).toBe(true);
    }
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it.each([false, true])("列数、孰高和仅正式比较，按原目标重验并贯穿恢复，反序 %s", async reverse => {
    for (const goal of [{metric_code: "M1"}, order, published]) {
      const f = await confirmed(base, reverse);
      const args = {...card, target_change: change({...goal, org_names: [...names].reverse()})};
      const tool = createInquiryQueryTools().find(item => item.name === "metric_query");
      expect(tool && validateToolArguments(tool, {type:"toolCall", name:tool.name, id:"one",
        arguments:args})).toMatchObject(args);
      expect(inquiryToolAdmission(f.messages, "metric_query", args)).toBeUndefined();
      const result = await f.call("metric_query", args);
      expect(result.isError).not.toBe(true);
      const coordinate = {metric_code:"M1", org_codes:f.orgs, dates:[day]};
      const expected = goal === published ? [coordinate, {...coordinate,...goal}] : [{...coordinate,...goal}];
      for (const delivered of await reports(f)) expect(delivered).toEqual(expected);
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({org_codes: codes,
        plan: {steps: [{method: "observe", metric_refs: goal === published
          ? ["signed:D", "signed:M1"] : ["signed:M1"]}]}});
    }
  });
  it.each(["difference","rate"])("明确 %s 时按当前目录取正式项，批次选项不能改成推算", async role => {
    const f = await confirmed();
    const goal = {metric_code: "M1", comparisons: ["mom"], comparison_role: role};
    await f.call("metric_query", {...card, method:"compare", comparisons:["mom"],
      comparison_basis:"period_values", target_change:{mode:"new", required_metrics:[goal]}});
    expect(f.bind).toHaveBeenCalledWith(["M1"], expect.objectContaining({
      includeComparisons:true, includeGrowthRates:true,
    }));
    const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    expect(plan.steps[0]?.method).toBe("observe");
    expect(plan.steps[0]?.metric_refs).toEqual(["signed:M1", role === "rate" ? "signed:R" : "signed:D"].sort());
    expect(plan.steps[0]?.comparisons).toBeUndefined();
    for (const delivered of await reports(f)) expect(delivered).toContainEqual({...goal,org_codes:codes,dates:[day]});
  });

  it("已确认增量再次比较只使用该增量的两期，不回写基础编码", async () => {
    const f = await confirmed(delta);
    const wrong = await f.call("metric_query", {...card, target_change: change({...published,metric_code:"D"})});
    expect(wrong.details.code).toBe("ANALYSIS_COMPARISON_BASIS_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const goal = {metric_code:"D",comparison_basis:"period_values",comparisons:["yoy"]};
    const result = await f.call("metric_query", {...card, target_change: change(goal)});
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[
      {method:"compare",metric_refs:["signed:D"],comparisons:["yoy"]},
    ]}});
    const value = {metric_code:"D",org_codes:codes,dates:[day]};
    for (const delivered of await reports(f)) expect(delivered).toEqual([value,{...value,...goal}]);
  });

  it("页面改期同时约束查数和报告，重开与复用都不撤销孰高", async () => {
    const f = await confirmed();
    const date = "2026-08-28";
    f.request.timeOverride = {start:date,end:date};
    const bad = await f.call("metric_query",{...card,target_change:{...change(order),time:{expression:day}}});
    expect(bad.isError).toBe(true);
    const result = await f.call("metric_query",{...card,target_change:{...change(order),time:{expression:date}}});
    expect(result.isError).not.toBe(true);
    const replay = await f.call("metric_query",card);
    expect(replay.details.reused).toBe(true);
    const conflict = await f.call("metric_query",{...card,target_change:change({metric_code:"M1"})});
    expect(conflict.isError).toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({start:date,end:date});
    for (const delivered of await reports(f)) expect(delivered).toEqual([{...order,org_codes:codes,dates:[date]}]);
  });

  it("日期覆盖不代表已查询，后续未重复声明也要查询正式变化项", async () => {
    const f = await confirmed();
    const result = await f.call("metric_availability",{target_ref:"card",metric_refs:["M1"],
      target_change:change(published)});
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect((await f.call("metric_query",{...query,independent:true})).details.code).toBe("INQUIRY_TARGET_INCOMPLETE");
    expect((await f.call("metric_query",card)).isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[
      {method:"observe",metric_refs:["signed:D","signed:M1"]},
    ]}});
    for (const delivered of await reports(f)) expect(delivered).toContainEqual({...published,org_codes:codes,dates:[day]});
  });

  it("旧操作限定为取值时不能改成排名或推算，正式变化值仍是直接取值", async () => {
    const f = await confirmed();
    const target = f.admission.targets[0];
    if (!target) throw Error("card");
    target.operation = {kind:"value"};
    for (const goal of [{metric_code:"M1",ranking:true}, {...published,comparison_basis:"period_values"}]) {
      expect((await f.call("metric_query",{...card,target_change:change(goal)})).isError).toBe(true);
    }
    await f.call("metric_query",{...card,target_change:change(published)});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[
      {method:"observe",metric_refs:["signed:D","signed:M1"]},
    ]}});
  });

  it("服务临时失败后保留声明，实时与历史能复核，撤权立即终止", async () => {
    const f = await confirmed();
    f.backend.analysisExecute.mockRejectedValueOnce(new BackendApiError(503,"不可用","UNAVAILABLE"));
    const failure = await f.call("metric_query",{...card,target_change:change(published)});
    expect(failure.isError).toBe(true);
    const deny = () => { throw Error("scope"); };
    expect(historySources([failure.details],deny).organizationScopes).toContainEqual(codes);
    const tampered = structuredClone(failure.details);
    const snapshot = readInquiryTargetSnapshot(tampered.inquiry_admission_snapshot);
    if (!snapshot) throw Error("snapshot");
    tampered.inquiry_admission_snapshot = {...snapshot,required_metrics:[{...published,rows:[{}]}]};
    expect(() => historySources([tampered],deny)).toThrow("scope");
    await f.call("metric_query",card);
    for (const delivered of await reports(f)) expect(delivered).toContainEqual({...published,org_codes:codes,dates:[day]});
    f.bind.mockRejectedValueOnce(new BackendApiError(403,"无权访问","DENIED"));
    await expect(f.call("metric_query",card)).rejects.toMatchObject({status:403});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it("补充升降方向不能抵消旧卡片已确认的正式增量数值", async () => {
    const f = await confirmed(delta);
    const goal = {metric_code:"D",relation:"direction"};
    expect((await f.call("metric_query",{...card,target_change:change(goal)})).isError).not.toBe(true);
    const value = {metric_code:"D",org_codes:codes,dates:[day]};
    for (const delivered of await reports(f)) expect(delivered).toEqual([value,{...value,...goal}]);
  });

  it.each(["metric_query", "metric_availability"])("%s 当前目录未绑定原指标也不丢失已接纳比较", async name => {
    const f = await confirmed();
    f.bind.mockResolvedValueOnce({items:[], missing_codes:["M1"]});
    const result = await f.call(name,{target_ref:"card",metric_refs:["M1"],target_change:change(published),
      ...(name === "metric_query" ? card : {})});
    expect(result.details.code).toBe("INQUIRY_TARGET_METRIC_UNAVAILABLE");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect(f.backend.dataAvailability).not.toHaveBeenCalled();
    expect(historySources([result.details],() => {throw Error("scope");}).organizationScopes).toContainEqual(codes);
    expect((await f.call("metric_query",card)).isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[
      {method:"observe",metric_refs:["signed:D","signed:M1"]},
    ]}});
    for (const delivered of await reports(f)) expect(delivered).toContainEqual({...published,org_codes:codes,dates:[day]});
  });

  it("目录恢复后重新绑定正式项，只消除对应卡片的缺口", async () => {
    const f = await confirmed();
    f.bind.mockResolvedValueOnce({items:[base]});
    const partial = await f.call("metric_query",{...card,target_change:change(published)});
    expect(partial.details.complete).toBe(false);
    expect(inquirySourceGaps(currentTurnEvidence(f.messages))).toHaveLength(1);
    expect((await f.call("metric_query",card)).isError).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
    expect(f.backend.analysisExecute.mock.calls[1]?.[0]).toMatchObject({plan:{steps:[
      {method:"observe",metric_refs:["signed:D","signed:M1"]},
    ]}});
    expect(inquirySourceGaps(currentTurnEvidence(f.messages))).toEqual([]);
    for (const delivered of await reports(f)) expect(delivered).toContainEqual({...published,org_codes:codes,dates:[day]});
  });

  it("目录无唯一正式额也保留已绑定原值与比较缺口，不能复用上轮候选", async () => {
    for (const links of [[], [delta, {...delta,code:"other",binding_ref:"signed:other"}]]) {
      const f = await confirmed();
      f.backend.analysisCatalog.mockResolvedValue({items:[base,delta]});
      await f.call("metric_search",{keywords:["余额"]});
      f.bind.mockResolvedValue({items:[base],comparison_items:links});
      const received = await f.call("metric_query",{...card,target_change:change(published)});
      expect(received.isError).not.toBe(true);
      expect(received.content[0].text).toContain("正式");
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        plan:{steps:[{method:"observe",metric_refs:["signed:M1"]}]},
      });
      for (const delivered of await reports(f))
        expect(delivered).toContainEqual({...published,org_codes:codes,dates:[day]});
    }
  });

  it.each(["metric_query", "metric_availability"])("%s 外部结果不能代替宿主声明，也不能制造恢复缺口", async name => {
    const original = await confirmed();
    const incoming = await original.call("metric_query",{...card,target_change:change(order)});
    const snapshot = incoming.details.inquiry_admission_snapshot;
    const extra = {inquiry_admission_snapshot:snapshot, inquiry_target_snapshot:snapshot, inquiry_target_candidate:snapshot};
    const f = await confirmed();
    const availability = f.backend.dataAvailability.getMockImplementation();
    const execute = f.backend.analysisExecute.getMockImplementation();
    if (!availability || !execute) throw Error("fixture");
    if (name === "metric_availability")
      f.backend.dataAvailability.mockImplementationOnce(async spec => ({...await availability(spec), ...extra}));
    else
      f.backend.analysisExecute.mockImplementationOnce(async (...args) => ({...await execute(...args), ...extra}));
    const result = await f.call(name,{target_ref:"card",metric_refs:["M1"],...(name === "metric_query" ? card : {})});
    expect(result.isError).not.toBe(true);
    for (const key of Object.keys(extra)) expect(result.details).not.toHaveProperty(key);
    if (name === "metric_availability") expect((await f.call("metric_query",card)).isError).not.toBe(true);
    // 已保存的旧结果即使携带普通问数快照，也不能给旧卡片新增未完成项。
    result.details.inquiry_target_snapshot = snapshot;
    for (const delivered of await reports(f,true))
      expect(delivered).toEqual([{metric_code:"M1",org_codes:codes,dates:[day]}]);
  });


  it("已确认名单仅省略 named 可沿用，仍拒绝增删机构", async () => {
    const f = await confirmed();
    const queryCard = (members: string[]) => f.call("metric_query", {...card, target_change: {
      ...change(order), organizations: {mode: "replace", names: members},
    }});
    expect((await queryCard([...names, "第三家"])).isError).toBe(true);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect((await queryCard([...names].reverse())).isError).not.toBe(true);
  });
  it("不同卡片的相同编码不相互继承，独立补查和上轮声明不会写入", async () => {
    const f = await confirmed();
    const target = f.admission.targets[0];
    if (!target) throw Error("card");
    const earlier = {start:"2026-07-31", end:"2026-07-31"};
    f.admission.targets.push({...target, targetRef:"other", source:{kind:"backend_task",taskId:"other"}, time:earlier});
    const invalid = await f.call("metric_query",{...card,target_ref:"other",target_change:change(order)});
    expect(invalid.isError).toBe(true);
    const first = await f.call("metric_query",{...card,target_change:change(order)});
    expect(first.isError).not.toBe(true);
    const other = await f.call("metric_query",{...card,target_ref:"other"});
    expect(other.isError).not.toBe(true);
    expect((await f.call("metric_query",{...query,independent:true,target_change:change(published)})).isError).toBe(true);
    const expected = [{...order,org_codes:codes,dates:[day]},{metric_code:"M1",org_codes:codes,dates:[earlier.start]}];
    for (const delivered of await reports(f)) expect(delivered).toEqual(expected);
    const next = {operationId:"op-2"};
    expect(inquiryDeliveryScope(undefined,f.admission,next,f.messages).required_observations)
      .toEqual(expected.map(item => ({metric_code:item.metric_code,org_codes:codes,dates:item.dates})));
  });

  it.each(["metric_query","metric_availability"])("%s 单次操作只读一次本轮目标及回执", async name => {
    const f = await confirmed();
    const read = vi.fn(() => Promise.resolve(f.messages));
    f.request.turnMessages = read;
    const result = await f.call(name,{target_ref:"card",metric_refs:["M1"],target_change:change(order),
      ...(name === "metric_query" ? card : {})});
    expect(result.isError).not.toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("同一参考期部分目标缺失时不允许将两期比较扩展到整张卡片", async () => {
    const f = await confirmed();
    const target = f.admission.targets[0];
    if (!target) throw Error("card");
    target.metrics = {codes:["M1","D"],names:[base.name,delta.name]};
    const result = await f.call("metric_query",{...card,target_change:{mode:"update",base_ref:"card",
      required_metrics:[{metric_code:"D",comparison_basis:"period_values",comparisons:["mom"]},
        {metric_code:"M1",comparison_basis:"period_values",comparisons:["yoy"]}]}});
    expect(result.details.correction_fields).toContain("target_change");
    expect(f.bind).not.toHaveBeenCalled();
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("声明的基期与旧卡片本批参数冲突应在取数前指出", async () => {
    const f = await confirmed();
    const result = await f.call("metric_query",{...card,method:"compare",comparisons:["yoy"],
      target_change:change(published)});
    expect(result.isError).toBe(true);
    expect(result.details.correction_fields).toContain("comparisons");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("覆盖先确认原值，明确要求孰高时可追加义务，不能删除", async () => {
    const f = await confirmed();
    const inspected = await f.call("metric_availability",{target_ref:"card",metric_refs:["M1"],
      target_change:change({metric_code:"M1"})});
    expect(inspected.isError).not.toBe(true);
    const result = await f.call("metric_query",{...card,target_change:change(order)});
    expect(result.isError).not.toBe(true);
    for (const delivered of await reports(f)) expect(delivered).toEqual([{...order,org_codes:codes,dates:[day]}]);
  });

  it.each(["metric_query","metric_availability"])("等价声明归一后只绑定一次，可实时和历史复核 %s", async tool => {
    const f = await confirmed();
    const args = {target_ref:card.target_ref, metric_refs:card.metric_refs,
      target_change:{mode:"new",required_metrics:[published,{...published,org_names:names}]},
      ...(tool === "metric_query" ? card : {})};
    const result = await f.call(tool,args);
    expect(result.isError).not.toBe(true);
    const snapshot = readInquiryTargetSnapshot(result.details.inquiry_admission_snapshot);
    expect(snapshot?.required_metrics).toEqual([published]);
    expect(historySources([result.details],() => {throw Error("scope");}).organizationScopes).toContainEqual(codes);
    expect((await f.call("metric_query",card)).isError).not.toBe(true);
    for (const delivered of await reports(f)) expect(delivered).toHaveLength(2);
  });

  it.each([true,false])("不可执行的混合口径不能因先查日期而锁死本轮 %s", async locked => {
    const f = await confirmed();
    const target = f.admission.targets[0];
    if (!target) throw Error("card");
    if (locked) target.operation = {kind:"value"};
    const periods = {...published,comparison_basis:"period_values"};
    const bad = await f.call("metric_availability",{target_ref:"card",metric_refs:["M1"],
      target_change:{mode:"new",required_metrics:locked ? [periods] : [periods,published]}});
    expect(bad.isError).toBe(true);
    expect(f.backend.dataAvailability).not.toHaveBeenCalled();
    const good = await f.call("metric_query",{...card,target_change:change(published)});
    expect(good.isError).not.toBe(true);
    for (const delivered of await reports(f)) expect(delivered).toContainEqual({...published,org_codes:codes,dates:[day]});
  });

  it("可信点击能补齐待确认时间，不能替代其他未确认条件", async () => {
    const f = await confirmed();
    const target = f.admission.targets[0];
    if (!target) throw Error("card");
    delete target.time;
    target.pending = [{field:"time",reason:"unresolved"}];
    const args = {...card,target_change:change(order)};
    expect((await f.call("metric_query",args)).isError).toBe(true);
    f.request.timeOverride = {start:day,end:day};
    expect((await f.call("metric_query",args)).isError).not.toBe(true);
    for (const delivered of await reports(f)) expect(delivered).toEqual([{...order,org_codes:codes,dates:[day]}]);
    target.pending.push({field:"metrics",reason:"unresolved"});
    expect((await f.call("metric_query",args)).isError).toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it.each([
    {metric_code:"M2"}, {...order, org_names:["甲行"]}, {...order, comparisons:["mom"]},
    {...published, comparisons:undefined}, {...published, comparison_role:undefined},
  ])("不能改写确认的范围或接受矛盾声明 %j", async goal => {
    const f = await confirmed();
    const bad = await f.call("metric_query", {...card, target_change: change(goal)});
    expect(bad.isError).toBe(true);
    expect(bad.details.correction_fields).toContain("target_change");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect((await f.call("metric_query", {...card, target_change: change(order)})).isError).not.toBe(true);
  });
});

describe("用户必答项、查询批次和交付范围", () => {
  const base = {...descriptor, base_name: "测试余额", source_metric_code: "M1", value_basis: "当日数"};
  const changes = (["mom", "yoy", "ytd"] as const).flatMap((period, i) =>
    ["D", "R"].map(type => ({
      ...base,
      code: period + type,
      name: "余额" + period + type,
      binding_ref: "signed:" + period + type,
      value_basis: ["较上月", "较同期", "较年初"][i] + (type === "R" ? "增幅" : ""),
      base_metric_code: base.code,
      comparison_period: period,
      ...(type === "R" ? {unit: "%", value_encoding: "ratio" as const} : {}),
    })),
  );
  const target = {
    mode: "new", topic: "余额变化", time: {expression: "7月末"},
    organizations: {mode: "replace", scope: "named", names: ["3200"]},
  };
  async function start(catalog = changes) {
    const f = fixture();
    f.request.executionFlow = "inquiry_v1";
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    const items = [base, ...catalog];
    f.backend.analysisCatalog.mockResolvedValue({items, total: items.length, page: 1, page_size: 12});
    await f.call("metric_search", {keywords: ["测试余额"]});
    f.backend.analysisExecute.mockImplementation(payload => {
      const plan = payload.plan as AnalysisPlan;
      const metrics = items.filter(item => plan.steps.some(step => step.metric_refs.includes(item.binding_ref)));
      const facts = metrics.map((item, index) => ({
        ...evidence().evidence_items[0], ref: "fact-" + index, metric_code: item.code,
        metric_name: item.name, org_name: "测试机构", date: payload.start, unit: item.unit,
        fact_id: "fact:values:" + index + ":metric_value",
      }));
      return Promise.resolve(evidence({
        plan, execution_mode: "inquiry", metric_descriptors: metrics, evidence_items: facts,
        org_names: ["测试机构"], actual_dates: [payload.start], analysis_date: payload.start,
        tasks: [{task_id: "values", result_id: "observed", status: "succeeded"}],
        rows: facts.map(item => ({stat_date: item.date, org_code: item.org_code, metric_code: item.metric_code,
          metric_value: item.value, fact_id: item.fact_id})),
      }));
    });
    return f;
  }
  it.each([
    {method: "compare", refs: ["M1"], role: undefined, types: ["D", "R"]},
    {method: "compare", refs: ["k1"], role: "rate", types: ["R"]},
    {method: "compare", refs: ["M1"], role: "difference", types: ["D"]},
    {method: "observe", refs: ["momD", "yoyD"], role: "difference", types: ["D"]},
    {method: "observe", refs: ["yoyR", "momR"], role: "rate", types: ["R"]},
  ])("只声明一次比较要求，$method $refs $role 的正常交付与超时恢复使用相同目标", async ({method, refs, role, types}) => {
    const first = await start();
    const prior = await first.call("metric_query", {
      ...query, target_change: {...target, required_metrics: [{metric_code: base.code}]},
    });
    const baseline = readInquiryTargetSnapshot(prior.details.inquiry_target_snapshot);
    if (!baseline) throw Error("缺少上轮目标");
    const f = await start();
    f.request.operationId = "op-2";
    f.request.inquiryTargetContext = {version: 1, time_contract: 3, baseline};
    const periods = ["yoy", "mom"];
    const goal = {metric_code: base.code, comparisons: periods, ...(role ? {comparison_role: role} : {})};
    const result = await f.call("metric_query", {
      purpose: "了解变化", metric_refs: refs, method,
      target_change: {mode: "update", base_ref: baseline.ref, required_metrics: [goal]},
    });
    expect(result.details.code).toBeUndefined();
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.method).toBe("observe");
    expect([...(plan.steps[0]?.metric_refs ?? [])].sort()).toEqual(
      periods.flatMap(period => types.map(type => "signed:" + period + type)).sort(),
    );
    const snapshot = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
    if (!snapshot) throw Error("没有接纳本轮目标");
    expect(snapshot.required_metrics).toEqual([goal]);
    const expected = [{...goal, org_codes: ["3200"], dates: ["2026-07-31"]}];
    const coverage = inquiryTargetCoverage(f.messages, snapshot);
    expect(coverage.complete).toBe(true);
    expect(inquiryDeliveryScope(coverage).required_observations).toEqual(expected);
    const report = vi.fn<BackendClient["analysisReport"]>().mockImplementation(payload => Promise.resolve(
      payload.preview ? {kind: "analysis_report_preview", status: "succeeded", preview_text: "取值"}
        : {kind: "business_report", status: "succeeded", public_answer: "取值",
          report: {summary: "取值", body_evidence: [{paragraph: 1, evidence_refs: ["fact-0", "fact-1"]}]}}));
    f.request.backend.analysisReport = report;
    const source = currentTurnEvidence(f.messages).find(item => item.evidence.kind === "analysis_evidence");
    if (!source) throw Error("没有已授权回执");
    const body = "{{" + source.ref + ".v1}} {{" + source.ref + ".v2}}";
    await createInquiryReportPreview()(body, f.request);
    await executeInquiryReport({body, charts: []}, f.request);
    await runTool(createPartialAnalysisTool(), {reason: "model_timeout"}, f.request);
    expect(report.mock.calls.map(([p]) => [!!p.preview, !!p.fallback])).toEqual([
      [true, false], [false, false], [false, true],
    ]);
    for (const [payload] of report.mock.calls) expect(payload.required_observations).toEqual(expected);
  });
  it.each([["yoyR", "yoyD"], ["yoyD", "yoyR"]])(
    "明确选取的观察项不因另一项的角色而被筛掉 %s %s", async (a, b) => {
      const f = await start();
      const goals = [{metric_code: base.code, comparisons: ["yoy"], comparison_role: "rate"}, {metric_code: "yoyD"}];
      const result = await f.call("metric_query", {purpose: "按所选口径列出变化", method: "observe", metric_refs: [a, b],
        target_change: {...target, required_metrics: goals}});
      expect(result.isError).not.toBe(true);
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        plan: {steps: [{method: "observe", metric_refs: ["signed:" + a, "signed:" + b].sort()}]},
      });
      const snapshot = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
      if (!snapshot) throw Error("未接纳目标");
      expect(inquiryTargetCoverage(f.messages, snapshot).complete).toBe(true);
    },
  );
  it.each([false, true])("观察基础指标时同批核实明确声明的两期变动额和增幅，保留原值且不扩充必答项，倒序 %s", async reverse => {
    const f = await start();
    const goals = ["difference", "rate"].map(comparison_role => ({
      metric_code: base.code, comparisons: reverse ? ["mom", "yoy"] : ["yoy", "mom"], comparison_role,
    }));
    if (reverse) goals.reverse();
    const result = await f.call("metric_query", {purpose:"对照前期", method:"observe",
      metric_refs:reverse ? ["momD", "k1"] : [base.code], target_change:{...target,required_metrics:goals}});
    expect(result.isError).not.toBe(true);
    const snapshot = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
    if (!snapshot) throw Error("未接纳目标");
    expect(snapshot.required_metrics).toEqual(goals);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    expect([...plan.steps.flatMap(step => step.metric_refs)].sort()).toEqual(
      ["signed:M1", "signed:momD", "signed:momR", "signed:yoyD", "signed:yoyR"]);
    expect(inquiryTargetCoverage(f.messages,snapshot).complete).toBe(true);
  });

  it.each(["period_values","ambiguous","bounded"])("原值仍可独立交付，不自动扩展到未声明或冲突口径 %s", async variant => {
    const extra = changes.slice(0,1).map(item => ({...item,code:"other",binding_ref:"signed:other"}));
    const f = await start(variant === "ambiguous" ? [...changes,...extra] : changes);
    const goal = {metric_code:base.code, comparisons:["mom","yoy"], comparison_role:"difference",
      ...(variant === "period_values" ? {comparison_basis:"period_values"} : {})};
    const result = await f.call("metric_query", {purpose:"先看余额", method:"observe",
      metric_refs:["k1"], ...(variant === "bounded" ? {comparisons:["yoy"]} : {}),
      target_change:{...target,required_metrics:[goal]}});
    expect(result.isError).not.toBe(true);
    const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    const refs = plan.steps.flatMap(step => step.metric_refs);
    expect(refs).toContain("signed:M1");
    expect(refs).not.toContain("signed:momD");
    expect(refs).not.toContain("signed:other");
    expect(refs).not.toContain("signed:yoyR");
    if (variant === "period_values") expect(refs).toEqual(["signed:M1"]);
    else expect(refs).toContain("signed:yoyD");
  });

  it.each(["M1", "yoyR", "momD"])("辅助观察 %s 按原意取数，不重复此前差额，不增加必答项", async code => {
    const f = await start();
    const goal = {metric_code: base.code, comparisons: ["yoy"], comparison_role: "difference"};
    await f.call("metric_query", {purpose: "先对照上年", method: "compare", metric_refs: [base.code],
      target_change: {...target, required_metrics: [goal]}});
    const result = await f.call("metric_query", {purpose: "再核实一项背景", method: "observe", metric_refs: [code]});
    const metric = [base, ...changes].find(item => item.code === code);
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls.map(([request]) => (request.plan as AnalysisPlan).steps[0]?.metric_refs))
      .toEqual([["signed:yoyD"], [metric?.binding_ref]]);
    const snapshot = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
    expect(snapshot?.required_metrics).toEqual([goal]);
  });
  it("新调查不能替代用户指定的两期增量本身", async () => {
    const f = await start();
    const goal = {metric_code: "momD", comparisons: ["yoy"], comparison_basis: "period_values"};
    const result = await f.call("metric_query", {
      purpose: "比较两个年度同一月份的月增量", metric_refs: ["momD"], method: "compare",
      target_change: {...target, required_metrics: [goal]},
    });
    expect(result.details.code).toBeUndefined();
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      plan: {steps: [{method: "compare", comparisons: ["yoy"], metric_refs: ["signed:momD"]}]},
    });
    const snapshot = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
    expect(snapshot?.required_metrics).toEqual([goal]);
  });
  it("同角色的正式目录冲突时不选首项，也不记作已接纳的比较或转用两期原值", async () => {
    const more = changes.map(item => ({...item, code: "second-" + item.code, binding_ref: "signed:second-" + item.code}));
    const f = await start([...changes.slice(0, 2), ...more.slice(0, 2)]);
    const result = await f.call("metric_query", {
      purpose: "核对上月", metric_refs: ["M1"], method: "compare", comparisons: ["mom"],
      target_change: {...target, required_metrics: [{metric_code: "M1", comparisons: ["mom"]}]},
    });
    expect(result.isError).toBe(true);
    expect(result.details.inquiry_target_snapshot).toBeUndefined();
    expect(result.details.inquiry_target_candidate).toBeUndefined();
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });
});

describe("正式变化与实际比较对象", () => {
  it.each(["基础值", "增量", "目录故障"])("未通过口径核验的目标不能经后续省略声明锁定：%s", async mode => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1};
    const base = {...descriptor, value_basis: "当日数"};
    const delta = {...descriptor, code: "D", binding_ref: "signed:D", value_basis: "较同期",
      base_metric_code: base.code, comparison_period: "yoy"};
    const bind = vi.fn<BackendClient["analysisBindMetrics"]>().mockResolvedValue({
      items: [base, delta], comparison_items: [delta], growth_rate_items: [],
    });
    if (mode === "目录故障") bind.mockRejectedValueOnce(new BackendApiError(503, "目录不可用"));
    f.backend.analysisCatalog.mockResolvedValue({items: [base, delta], total: 2, page: 1, page_size: 12});
    await f.call("metric_search", {keywords: ["测试余额"]});
    f.request.backend.analysisBindMetrics = bind;
    const metric_code = mode === "增量" ? delta.code : base.code;
    const change = {mode: "new", topic: "变化", date: "2026-07-31",
      organizations: {mode: "replace", scope: "named", names: ["3200"]}};
    const args = {...query, method: "compare", metric_refs: [metric_code]};
    const first = await f.call("metric_query", {...args, target_change: {...change, required_metrics: [
      {metric_code, comparisons: ["yoy"], comparison_role: "rate"},
    ]}});
    expect(first.details.code).toBe(mode === "目录故障"
      ? "ANALYSIS_CATALOG_UNAVAILABLE" : "ANALYSIS_COMPARISON_BASIS_REQUIRED");
    const implicit = await f.call("metric_query", args);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect(implicit.isError).toBe(true);
    expect(first.details.inquiry_target_candidate).toBeUndefined();
    expect(first.details.inquiry_target_snapshot).toBeUndefined();
    const corrected = await f.call("metric_query", {...query, metric_refs: [base.code], method: "compare",
      comparisons: ["yoy"], target_change: {...change, required_metrics: [
        {metric_code: base.code, comparisons: ["yoy"], comparison_role: "difference", comparison_basis: "published"},
      ]}});
    expect(corrected.isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      plan: {steps: [{method: "observe", metric_refs: [delta.binding_ref]}]},
    });
  });

  it.each(["difference", "rate"])("新轮继承已执行短号时先恢复身份再选正式 %s", async role => {
    const base = {...descriptor, value_basis: "当日数"};
    const delta = {...base, code: "D", name: "测试余额同比变化", binding_ref: "signed:D",
      base_metric_code: base.code, value_basis: "较同期", comparison_period: "yoy"};
    const rate = {...delta, code: "R", name: "测试余额同比增幅", binding_ref: "signed:R",
      value_basis: "较同期增幅", unit: "%", value_encoding: "ratio"};
    const first = fixture();
    first.request.inquiryTargetContext = {version: 1};
    first.backend.analysisCatalog.mockResolvedValue({items: [base], total: 1, page: 1, page_size: 12});
    first.backend.analysisExecute.mockImplementation(({plan}) =>
      Promise.resolve(evidence({plan, metric_descriptors: [base], execution_mode: "inquiry"})));
    await first.call("metric_search", {keywords: ["测试余额"]});
    const parent = await first.call("metric_query", {...query, target_change: {
      mode: "new", topic: "余额", date: "2026-07-31",
      organizations: {mode: "replace", scope: "named", names: ["3200"]},
    }});
    const baseline = readInquiryTargetSnapshot(parent.details.inquiry_target_snapshot);
    if (!baseline) throw Error(String(parent.details.code));
    for (const basis of ["published", undefined]) {
      const next = fixture([...first.messages, {role: "user", content: "再看看同比", timestamp: 1}]);
      next.request.operationId = "op-2";
      next.request.originalMessage = "再看看同比";
      next.request.inquiryTargetContext = {version: 1, baseline};
      next.request.backend.analysisBindMetrics = vi.fn<BackendClient["analysisBindMetrics"]>().mockResolvedValue({
        items: [base], comparison_items: [delta], growth_rate_items: [rate],
      });
      const result = await next.call("metric_query", {...query, method: "compare", comparisons: ["yoy"],
        target_change: {mode: "update", base_ref: baseline.ref, required_metrics: [
          {metric_code: base.code, comparisons: ["yoy"], comparison_role: role,
            ...(basis ? {comparison_basis: basis} : {})},
        ]}});
      expect(result.details.code).toBeUndefined();
      expect(next.backend.analysisExecute).toHaveBeenCalledTimes(1);
      expect(next.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        plan: {steps: [{method: "observe", metric_refs: [role === "difference" ? "signed:D" : "signed:R"]}]},
      });
    }
  });

  it.each(["observe", "trend"])("连续走势随目标交付，独立于 %s 调查", async method => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    f.resolveDate.mockResolvedValue({status: "resolved", value: {start: "2026-07-01", end: "2026-07-31"}});
    await f.call("metric_search", {keywords: ["余额"]});
    const goal = {metric_code: "M1", relation: "trend"};
    const target = {
      mode: "new", topic: "走势", time: {expression: "七月"},
      organizations: {mode: "replace", scope: "named", names: ["3200"]},
    };
    for (const incompatible of [{ranking: true}, {comparisons: ["mom"]}]) {
      const rejected = await f.call("metric_query", {...query, method,
        target_change: {...target, required_metrics: [{...goal, ...incompatible}]}});
      expect(rejected.isError).toBe(true);
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    }
    const result = await f.call("metric_query", {...query, method,
      target_change: {...target, required_metrics: [goal]}});
    const snapshot = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
    if (!snapshot) throw Error(String(result.details.code));
    expect(inquiryDeliveryScope(inquiryTargetCoverage(f.messages, snapshot))).toMatchObject({
      required_observations: [{...goal, org_codes: ["3200"]}],
    });
  });

  it.each([["difference", undefined],["rate", undefined],["difference", "period_values"],["rate", "period_values"]])("目标优先查询正式 %s，批次选择 %s 不得越权", async (role, basis) => {
    const f = fixture();
    f.request.inquiryTargetContext = {version:1};
    const base = {...descriptor, value_basis:"当日数"};
    const delta = {...descriptor,code:"delta",binding_ref:"signed:delta",base_metric_code:"M1",value_basis:"较上月",comparison_period:"mom"};
    const rate = {...delta,code:"growth",binding_ref:"signed:growth",value_basis:"较上月增幅",unit:"%",value_encoding:"ratio"};
    f.backend.analysisCatalog.mockResolvedValue({items:[base,delta,rate],total:3,page:1,page_size:12});
    await f.call("metric_search",{keywords:["测试余额"]});
    const target_change = {mode:"new", topic:"变动",organizations:{mode:"replace",scope:"named",names:["3200"]},
      time:{expression:"7月末"},required_metrics:[{metric_code:"delta",comparisons:["mom"]}]};
    const first = await f.call("metric_query",{...query,metric_refs:["delta"],target_change});
    expect(first.details).toMatchObject({code:"ANALYSIS_COMPARISON_BASIS_REQUIRED"});
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const args = {...query,method:"compare",metric_refs:["M1"],comparisons:["mom"],
      ...(basis ? {comparison_basis:basis} : {})};
    // 批次声明的上月比较不能顶替用户指定的同期，即便两种类型都能查到。
    const ambiguous = await f.call("metric_query",{...args, target_change:{...target_change,
      required_metrics:[{metric_code:"M1",comparisons:["yoy"],comparison_role:role}]}});
    expect(ambiguous.details).toMatchObject({code:"ANALYSIS_COMPARISON_BASIS_REQUIRED"});
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query",{...args,
      target_change:{...target_change,required_metrics:[{metric_code:"M1",comparisons:["mom"],comparison_role:role}]}});
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[{method:"observe",
      metric_refs:[role==="difference"?"signed:delta":"signed:growth"]}]}});
  });
});

describe("归因时读取正式变动额", () => {
  const base = { ...descriptor, source_metric_code: "D", base_name: "测试余额", value_basis: "当日数" };
  const difference = { ...base, code: "M2", name: "测试余额较上月", binding_ref: "signed:M2", value_basis: "较上月" };
  const unrelated = { ...base, code: "M3", name: "测试收入", binding_ref: "signed:M3", source_metric_code: "R", base_name: "测试收入" };

  it.each([
    { title: "解释正式差额时直接查已发布值", attribution: true, choose: "published", codes: ["M1", "M2"], periods: ["mom"], expected: "observe" },
    { title: "本轮先确认覆盖再取正式差额", attribution: true, choose: "published", availabilityFirst: true, codes: ["M1", "M2"], periods: ["mom"], expected: "observe" },
    { title: "单一统计日也允许明确比较余额及其差额各自的两期观测值", attribution: true, choose: "observations", codes: ["M1", "M2"], periods: ["mom"], expected: "compare" },
    { title: "普通的两期比较", attribution: false, codes: ["M1", "M2"], periods: ["mom"], expected: "compare" },
    { title: "明确比较差额本身", attribution: true, codes: ["M2"], periods: ["mom"], expected: "compare" },
    { title: "多期比较仍需全部基期", attribution: true, codes: ["M1", "M2"], periods: ["mom", "yoy"], expected: "compare" },
    { title: "另一个指标仍需要基期", attribution: true, codes: ["M3", "M2"], periods: ["mom"], expected: "compare" },
    { title: "保留指定多个统计日的比较", attribution: true, codes: ["M1", "M2"], periods: ["mom"], dates: ["2026-07-27", "2026-08-27"], expected: "compare" },
  ])("$title", async ({ attribution, choose, availabilityFirst, codes, periods, dates, expected }) => {
    const f = fixture();
    f.request.originalMessage = choose === "observations" ? "请解释变化，也比较余额和已发布差额各自与上月的观测值"
      : attribution ? "请解释这次变动" : "比较上月和本期的取值";
    f.request.inquiryTargetContext = { version: 1 };
    f.backend.analysisCatalog.mockResolvedValue({ items: [base, difference, unrelated], total: 3, page: 1, page_size: 12 });
    if (dates) f.resolveDate.mockResolvedValue({ status: "resolved", value: {
      start: dates[0]!, end: dates[1]!, dates, record_selection: "exact",
    } });
    await f.call("metric_search", { keywords: ["测试余额"] });
    const targetChange = { mode: "new", topic: "测试余额变化",
      organizations: { mode: "replace", scope: "named", names: ["3200"] },
      time: { expression: dates ? dates.join("、") : "2026-08-27" },
      ...(attribution ? { attribution_request: true } : {}),
    };
    if (availabilityFirst) {
      const coverage = await f.call("metric_availability", { metric_refs: codes, target_change: targetChange });
      expect(coverage.isError, JSON.stringify(coverage.content)).not.toBe(true);
    }
    const args = {
      ...query, metric_refs: codes, method: "compare", comparisons: periods,
      ...(availabilityFirst ? {} : { target_change: targetChange }),
    };
    let result = await f.call("metric_query", args);
    if (choose) {
      expect(result.details).toMatchObject({ code: "ANALYSIS_COMPARISON_BASIS_REQUIRED" });
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      result = await f.call("metric_query", choose === "published"
        ? { ...query, metric_refs: codes, method: "observe" }
        : { ...args, comparison_basis: "period_values" });
    }
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const plan = f.backend.analysisExecute.mock.calls[0]![0].plan as AnalysisPlan;
    expect(plan.steps[0]!.method).toBe(expected);
    expect(plan.steps[0]!.comparisons).toEqual(expected === "compare" ? periods : undefined);
    expect(plan.steps[0]!.metric_refs).toEqual(codes.map(code => "signed:" + code).sort());
  });
});
const secondDescriptor = { ...descriptor, code: "M2", name: "测试收入", binding_ref: "signed:M2" };

describe("失败回执按实际纠正条件保留调查", () => {
  it.each(["metric_query", "metric_availability"])("%s允许全机构空名单，实际请求仍覆盖授权集合", async (name) => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1, time_contract: 2 };
    await f.call("metric_search", { keywords: ["余额"] });
    const args = {
      ...(name === "metric_query" ? { purpose: "查询全机构余额", method: "observe" } : {}),
      metric_refs: ["k1"], scope: "all_banks", org_names: [],
      target_change: {
        mode: "new", topic: "存款余额", time: { expression: "2026-07-31" },
        organizations: { mode: "replace", scope: "all_banks", names: [] },
      },
    };
    const tool = createInquiryQueryTools().find((item) => item.name === name)!;
    expect(() => {
      validateToolArguments(tool, { type: "toolCall", id: "all-banks", name, arguments: args });
    }).not.toThrow();
    const result = await f.call(name, args);
    expect(result.isError).not.toBe(true);
    expect(result.details).toMatchObject({ inquiry_target_snapshot: {
      organizations: { codes: ["3200", "3201"], scope: { kind: "authorized_cohort" } },
    } });
    expect(f.backend.resolveOrganizationScope).toHaveBeenCalled();
    const payload = name === "metric_query"
      ? f.backend.analysisExecute.mock.calls[0]?.[0]
      : f.backend.dataAvailability.mock.calls[0]?.[0];
    expect(payload).toMatchObject(name === "metric_query" ? {
      organization_scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
      scope_fingerprint: "scope-token", org_codes: [],
    } : { org_codes: ["3200", "3201"] });
  });

  it("机构待确认状态透传给运行层，保留真实澄清出口", async () => {
    const f = fixture();
    f.resolveOrganizations.mockResolvedValue({ status: "ambiguous", candidates: [] });
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", query);
    expect(result.details).toMatchObject({ code: "ANALYSIS_SCOPE_UNRESOLVED", resolution_status: "ambiguous" });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it.each(["metric_query", "metric_availability"])("%s目标解析的候选穿过包装层，预算末尾仍可澄清", async (name) => {
    const f = fixture(Array.from({ length: 15 }, (_, index) => ({
      role: "toolResult", toolName: "metric_query", toolCallId: `invalid-${index}`,
      isError: true, content: [], timestamp: 0,
    })));
    f.request.inquiryTargetContext = { version: 1, time_contract: 2 };
    const resolution: FieldResolution = {
      status: "ambiguous",
      candidates: [{ value: { codes: ["A"], names: ["甲机构"] } }, { value: { codes: ["B"], names: ["乙机构"] } }],
    };
    f.resolveOrganizations.mockResolvedValue(resolution);
    const result = await f.call(name, {
      ...(name === "metric_query" ? { purpose: "查询余额", method: "observe" } : {}),
      metric_refs: ["k1"],
      target_change: {
        mode: "new", topic: "存款余额", time: { expression: "2026-07-31" },
        organizations: { mode: "replace", scope: "named", names: ["待确认机构"] },
      },
    });
    expect(f.messages).toHaveLength(16);
    expect(result.details).toMatchObject({ code: "ANALYSIS_SCOPE_UNRESOLVED", resolution_status: "ambiguous" });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ resolution });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect(f.backend.dataAvailability).not.toHaveBeenCalled();
    const next: Parameters<typeof inquiryResponse>[0] = {
      role: "assistant", content: [{ type: "toolCall", id: "clarify", name: CONVERSATION_REPLY,
        arguments: { answer: "请确认需要甲机构还是乙机构。" } }],
      api: "openai-completions", provider: "isolated", model: "isolated", stopReason: "toolUse", timestamp: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    expect(inquiryResponse(next, f.request, f.messages)).toBe(next);
  });

  it.each([
    { scope: "named", org_names: [] },
    { scope: "all_banks", org_names: ["3200"] },
  ])("查询机构不一致拒绝执行：$scope", async (organizations) => {
    const f = fixture();
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", { ...query, ...organizations });
    expect(result.details).toMatchObject({ code: "ANALYSIS_SCOPE_INVALID" });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  async function attempt(f: ReturnType<typeof fixture>, args: Record<string, unknown>, name = "metric_query") {
    f.messages.push({
      role: "assistant", content: [{type: "toolCall", id: `call-${f.messages.length + 1}`, name, arguments: args}],
      api: "openai-completions", provider: "isolated", model: "isolated", stopReason: "toolUse", timestamp: 0,
      usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
    });
    return f.call(name, args);
  }

  it.each(["metric_query", "metric_availability"])("逐项消除正式指标别名重复后继续，别名互换仍停止：%s", async name => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValue({items: [descriptor, secondDescriptor], total: 2});
    await f.call("metric_search", {keywords: ["余额"]});
    await attempt(f, {...query, metric_refs: ["k1", "M1", "k2", "M2"]}, name);
    await attempt(f, {...query, metric_refs: ["k1", "k2", "M2"]}, name);
    expect(inquiryToolAdmission(f.messages, name, {...query, metric_refs: ["k1", "k2"]})).toBeUndefined();
    const corrected = [...f.messages];
    await attempt(f, {...query, metric_refs: ["M1", "M2", "k2"]}, name);
    expect(inquiryToolAdmission(f.messages, name, {...query, metric_refs: ["k1", "k2", "M2"]})).toHaveProperty("block");
    expect(inquiryToolAdmission(f.messages, name, {...query, metric_refs: ["k1", "k2"]})).toBeUndefined();
    f.messages.splice(0, f.messages.length, ...corrected);
    const result = await attempt(f, {...query, metric_refs: ["k1", "k2"]}, name);
    expect(result.isError).not.toBe(true);
    if (name === "metric_query") expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      plan: {steps: [expect.objectContaining({metric_refs: ["signed:M1", "signed:M2"]})]},
    });
    else expect(f.backend.dataAvailability.mock.calls[0]?.[0]).toMatchObject({metric_codes: ["M1", "M2"]});
  });

  it("新目标参数变更仍重新校验，相同错误请求重复后只阻止该请求", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1};
    await f.call("metric_search", {keywords: ["余额"]});
    const organizations = {mode: "replace", scope: "all_banks", names: ["3200"]};
    await attempt(f, {...query, target_change: {mode: "new", organizations}});
    await attempt(f, {...query, target_change: {mode: "new", organizations, topic: "存款"}});
    expect(inquiryToolAdmission(f.messages, "metric_query", {...query,
      target_change: {mode: "new", organizations, topic: "存款", date: "2026-08-27"}})).toBeUndefined();
    await attempt(f, {...query, target_change: {mode: "new", organizations, topic: "存款", date: "2026-08-27"}});
    expect(inquiryToolAdmission(f.messages, "metric_query", {...query, target_change: {mode: "new", topic: "存款", date: "2026-08-27",
      organizations: {mode: "replace", scope: "all_banks"}}})).toBeUndefined();
    const corrected = [...f.messages];
    const unchanged = {...query, target_change: {mode: "new", organizations, topic: "存款分析", date: "2026-07-31"}};
    await attempt(f, unchanged);
    expect(inquiryToolAdmission(f.messages, "metric_query", unchanged)).toBeUndefined();
    await attempt(f, unchanged);
    expect(inquiryToolAdmission(f.messages, "metric_query", unchanged)).toHaveProperty("block");
    f.messages.splice(0, f.messages.length, ...corrected);
    const result = await attempt(f, {...query, target_change: {mode: "new", topic: "存款", date: "2026-08-27",
      organizations: {mode: "replace", scope: "all_banks"}}});
    expect(result.isError).not.toBe(true);
    expect(result.details).toMatchObject({inquiry_target_snapshot: {topic: "存款",
      organizations: {codes: ["3200", "3201"]}}});
  });

  it.each(["metric_query", "metric_availability"])("接纳目标重绑定失败不阻断新参数和目标，相同请求重复后局部停止：%s", async name => {
    const f = fixture();
    f.request.inquiryAdmission = {targets: [acceptedTarget(), acceptedTarget({targetRef: "target-two",
      metrics: {codes: ["M1"], names: ["测试余额"]}})], answerReceipts: []};
    f.backend.analysisCatalog.mockResolvedValue({items: [], total: 0});
    await attempt(f, {...query, target_ref: "target-one", date: "2026-08-27"}, name);
    const first = [...f.messages];
    const unchanged = {...query, target_ref: "target-one", metric_refs: ["made-up"], org_names: ["其他机构"], date: "2026-07-31"};
    await attempt(f, unchanged, name);
    expect(f.backend.analysisCatalog.mock.calls.map(call => call.slice(0, 3)))
      .toEqual([["M2", 1, 30], ["M2", 1, 30]]);
    expect(inquiryToolAdmission(f.messages, name, unchanged)).toBeUndefined();
    await attempt(f, unchanged, name);
    expect(inquiryToolAdmission(f.messages, name, unchanged)).toHaveProperty("block");
    expect(inquiryToolAdmission(f.messages, name, {...query, target_ref: "target-two"})).toBeUndefined();
    f.messages.splice(0, f.messages.length, ...first);
    await attempt(f, {...query, target_ref: "target-two"}, name);
    expect(f.backend.analysisCatalog.mock.calls.at(-1)?.[0]).toBe("M1");
    expect(inquiryToolAdmission(f.messages, name, {...query, target_ref: "target-two"})).toBeUndefined();
  });

  it("单个接纳目标显式补齐后重新校验，仅重复显式请求才局部停止", async () => {
    const f = fixture();
    f.request.inquiryAdmission = {targets: [acceptedTarget()], answerReceipts: []};
    f.backend.analysisCatalog.mockResolvedValue({items: [], total: 0});
    await attempt(f, query);
    await attempt(f, {...query, target_ref: "target-one"});
    expect(inquiryToolAdmission(f.messages, "metric_query", {...query, target_ref: "target-one"})).toBeUndefined();
    await attempt(f, {...query, target_ref: "target-one"});
    expect(inquiryToolAdmission(f.messages, "metric_query", {...query, target_ref: "target-one"})).toHaveProperty("block");
  });
});

describe("关联知识在取数前提供正式候选", () => {
  const knowledge = (items = [descriptor, secondDescriptor]) => ({
    revision: "a".repeat(64),
    entries: [{ id: "deposit", title: "存款分析", text: "按本次问题选择需要的指标。", role: "方法参考", metric_codes: ["M1", "M2"] }],
    linked_catalog: { items, total: 2, has_more: false, unavailable_codes: [] },
  });

  it.each([31, 300])("%d项知识关联目录完整接纳，第三十一项与末项可直接绑定取数", async count => {
    const f = fixture();
    const codes = Array.from({ length: count }, (_, index) => `ORG_LINKED_${index + 1}`);
    const items = codes.map(code => ({ ...descriptor, code, binding_ref: `signed:${code}` }));
    f.backend.searchBusinessKnowledge.mockResolvedValue({
      revision: "a".repeat(64),
      entries: Array.from({ length: Math.ceil(count / 100) }, (_, index) => ({
        id: `linked-${index}`, title: "收益分析", text: "仅选择问题所需指标。", role: "方法参考",
        metric_codes: codes.slice(index * 100, (index + 1) * 100),
      })),
      linked_catalog: { items, total: count, has_more: false, unavailable_codes: [] },
    });
    const result = await loadTurnBusinessKnowledge(f.request, []);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("关联目录未接纳");
    expect(result.linked_catalog?.items.map(item => item.binding_ref)).toEqual(codes);
    const selected = [...new Set([codes[30]!, codes[count - 1]!])].sort();
    await f.call("metric_query", { ...query, metric_refs: selected });
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      plan: { steps: [expect.objectContaining({ metric_refs: selected.map(code => `signed:${code}`) })] },
    });
    expect(f.backend.analysisCatalog).not.toHaveBeenCalled();
  });

  it("重复知识关联只注册正式候选，未找到的编码不能凭知识正文获得绑定", async () => {
    const f = fixture();
    const code = "ORG_KNOWN", missing = "ORG_UNAVAILABLE";
    f.backend.searchBusinessKnowledge.mockResolvedValue({
      revision: "a".repeat(64),
      entries: ["first", "second"].map(id => ({
        id, title: "收益分析", text: "按正式口径分析。", role: "方法参考",
        metric_codes: [code, code, missing],
      })),
      linked_catalog: { items: [{ ...descriptor, code, binding_ref: `signed:${code}` }],
        total: 2, has_more: false, unavailable_codes: [missing] },
    });
    const result = await loadTurnBusinessKnowledge(f.request, []);
    expect(result).toMatchObject({ status: "ok", entries: [
      { metric_codes: [code, missing] }, { metric_codes: [code, missing] },
    ], linked_catalog: { items: [{ code, binding_ref: code }], unavailable_codes: [missing] } });
    const failed = await f.call("metric_query", { ...query, metric_refs: [missing] });
    expect(failed.details).toMatchObject({ kind: "inquiry_query_error", code: "ANALYSIS_BINDING_INVALID" });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query", { ...query, metric_refs: [code] });
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      plan: { steps: [expect.objectContaining({ metric_refs: [`signed:${code}`] })] },
    });
  });

  it.each(["plain","previous","knowledge","signature","code","extra","duplicate"])(
    "上一轮短引用只允许继续该目标已执行的同一指标 %s", async variant => {
      const first = fixture();
      first.request.inquiryTargetContext = {version:1};
      first.backend.analysisExecute.mockImplementation(payload => Promise.resolve(evidence({
        plan: payload.plan, execution_mode:"inquiry", metric_descriptors:[descriptor,secondDescriptor],
      })));
      await discoverBoth(first);
      const result = await first.call("metric_query", {purpose:"确认取值",method:"observe",
        metric_refs:["k1","k2"],target_change:{mode:"new",topic:"两个指标",
          time:{expression:"2026-07-31"},organizations:{mode:"replace",scope:"named",names:["3200"]}}});
      const baseline = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
      if (!baseline) throw new Error("未受理");
      const source = result.details as {binding_map:Record<string,string>, plan:AnalysisPlan,
        candidate_map:Array<{code:string,binding_ref:string}>};
      if (variant === "signature") source.binding_map.k1 = secondDescriptor.binding_ref;
      if (variant === "code") source.binding_map["code:M1"] = secondDescriptor.binding_ref;
      if (variant === "extra") for (const step of source.plan.steps) step.metric_refs = [secondDescriptor.binding_ref];
      if (variant === "duplicate") source.candidate_map.push({code:"M2",binding_ref:"k1"});
      const next = fixture([...first.messages,{role:"user",content:"继续",timestamp:1}]);
      Object.assign(next.request,{operationId:"op-next",originalMessage:"继续",inquiryTargetContext:{version:1,baseline}});
      if (variant === "previous") {
        Object.assign(next.backend,{
          matchMetricQuestion:(q:string) => Promise.resolve({mentions:q==="继续" ? [] : [{text:"测试收入",
            resolution:{status:"resolved",metadata:{match:"exact"},value:{codes:["M2"]}}}]}),
          analysisBindMetrics:() => Promise.resolve({items:[secondDescriptor]}),
        });
        expect(await inquiryTargetReference(next.request,next.messages)).toContain("previous_question_metrics");
      } else if (variant === "knowledge") {
        next.backend.searchBusinessKnowledge.mockResolvedValue(knowledge([secondDescriptor]));
        await loadTurnBusinessKnowledge(next.request, []);
      }
      const outcome = await next.call("metric_query",{purpose:"继续",method:"observe",
        metric_refs:[variant==="code"?"M1":"k1"],target_change:{mode:"continue",base_ref:baseline.ref}});
      if (["signature","extra","duplicate"].includes(variant)) {
        expect(next.backend.analysisExecute).not.toHaveBeenCalled();
        expect(outcome.details.code).toBe("ANALYSIS_BINDING_INVALID");
      } else {
        expect(next.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
          plan:{steps:[{metric_refs:[descriptor.binding_ref]}]},
        });
      }
    },
  );

  it("自动前置的正式候选可直接取数，只执行模型选择的指标", async () => {
    const f = fixture();
    f.backend.searchBusinessKnowledge.mockResolvedValue(knowledge());
    const result = await loadTurnBusinessKnowledge(f.request, []);
    expect(result).toMatchObject({ linked_catalog: { items: [
      { code: "M1", binding_ref: "M1" }, { code: "M2", binding_ref: "M2" },
    ] } });
    await f.call("metric_query", { ...query, metric_refs: ["M2"] });
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      org_codes: ["3200"], plan: { steps: [expect.objectContaining({ metric_refs: ["signed:M2"] })] },
    });
    expect(f.backend.analysisCatalog).not.toHaveBeenCalled();
  });

  it("主动查得的知识目录向模型展示同回执可恢复的短引用", async () => {
    const first = fixture();
    first.backend.searchBusinessKnowledge.mockResolvedValue(knowledge());
    const receipt = await runTool(createInquiryKnowledgeTool(),{query:"存款分析"},first.request) as InquiryToolTestResult;
    const visible: unknown = JSON.parse(receipt.content[0].text);
    expect(visible).toMatchObject({linked_catalog:{items:[{code:"M1",binding_ref:"k1"},{code:"M2",binding_ref:"k2"}]}});
    expect(receipt.details.binding_map).toMatchObject({k1:descriptor.binding_ref,k2:secondDescriptor.binding_ref});
  });

  it("跨轮重放历史不能覆盖本轮同编码的正式目录绑定", async () => {
    const first = fixture();
    await first.call("metric_search", {keywords: ["余额"]});
    const next = fixture([...first.messages, {role: "user", content: "换家机构", timestamp: 1}]);
    next.request.operationId = "new-op";
    next.backend.searchBusinessKnowledge.mockResolvedValue(knowledge([
      {...descriptor, binding_ref: "signed:M1:v2"}, secondDescriptor,
    ]));
    await loadTurnBusinessKnowledge(next.request, []);
    await next.call("metric_query", {...query, metric_refs: ["M1"], org_names: ["测试分行"]});
    expect(next.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      org_codes: ["3201"], plan: {steps: [{metric_refs: ["signed:M1:v2"]}]},
    });
  });

  it("重建请求后先恢复知识回执，再注册新候选，不改写已有短引用", async () => {
    const first = fixture();
    first.backend.searchBusinessKnowledge.mockResolvedValue(knowledge());
    const receipt = await runTool(createInquiryKnowledgeTool(), { query: "存款分析" }, first.request) as InquiryToolTestResult;
    const restored = fixture([{ role: "toolResult", toolName: "business_knowledge_search", toolCallId: "knowledge",
      content: receipt.content, details: receipt.details, isError: false, timestamp: 0 }]);
    restored.backend.searchBusinessKnowledge.mockResolvedValue(knowledge([secondDescriptor, descriptor]));
    const result = await loadTurnBusinessKnowledge(restored.request, []);
    expect(result).toMatchObject({ linked_catalog: { items: [
      { code: "M2", binding_ref: "M2" }, { code: "M1", binding_ref: "M1" },
    ] } });
    await restored.call("metric_query", query);
    expect(restored.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      plan: { steps: [expect.objectContaining({ metric_refs: ["signed:M1"] })] },
    });
  });

  it.each(["metric_query", "metric_availability"])("自动候选的失败回执保留正式绑定：%s", async (tool) => {
    const f = fixture();
    f.backend.searchBusinessKnowledge.mockResolvedValue(knowledge());
    await loadTurnBusinessKnowledge(f.request, []);
    const failed = await f.call(tool, { ...query, metric_refs: ["M1", "INVALID"] });
    expect(failed.details).toMatchObject({
      kind: "inquiry_query_error", status: "error", code: "ANALYSIS_BINDING_INVALID", correction_fields: ["metric_refs"],
      binding_map: { "code:M1": "signed:M1", "code:M2": "signed:M2" },
    });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });
});

describe("指标检索的分页边界与候选取数", () => {
  it("语义推荐关闭时零命中跨页大小复用，并保留关联目录", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValue({
      items: [], total: 0, page: 1, page_size: 12, has_more: false,
      semantic_suggestions: [],
      related_metrics: [secondDescriptor],
      relations: [{ id: "relation-1", parent: "M1", children: ["M2"] }],
      semantic_retrieval: { status: "disabled", notice: "未完成语义推荐；不能据此断言没有相关指标。" },
    });
    const first = await f.call("metric_search", { keywords: ["分红"] });
    expect(first.details.no_new_evidence).not.toBe(true);
    const repeated = await f.call("metric_search", { keywords: [" 分红 "], page_size: 30 });
    type EmptyCatalogView = { results: [{ relations: unknown; semantic_suggestions: unknown;
      semantic_retrieval: { status: string; notice: string } }] };
    const firstView = JSON.parse(first.content[0].text) as EmptyCatalogView;
    const view = JSON.parse(repeated.content[0].text) as EmptyCatalogView;
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(1);
    expect(view).toMatchObject({ no_new_evidence: true, reused: true,
      results: [{ keyword: "分红", page: 1, page_size: 30, total: 0, has_more: false,
        semantic_suggestions: [],
        related_metrics: [{ code: "M2", binding_ref: "k1" }] }] });
    expect(view.results[0].relations).toEqual(firstView.results[0].relations);
    expect(view.results[0].semantic_retrieval).toMatchObject({ status: "disabled" });
    expect(view.results[0].semantic_retrieval.notice).toContain("未启用");
    expect(view.results[0].semantic_retrieval.notice).not.toContain("未完成语义推荐");
    expect(repeated.details.search_summary).toEqual({ candidate_count: 0, has_more: false, reused: true, exhausted: false });
    const outOfRange = await f.call("metric_search", { keywords: ["分红"], page: 2, page_size: 30 });
    expect(outOfRange.details.search_summary).toEqual({ candidate_count: 0, has_more: false, reused: true, exhausted: true });
    const backToFirst = await f.call("metric_search", { keywords: ["分红"], page_size: 6 });
    expect(backToFirst.details.search_summary).toEqual({ candidate_count: 0, has_more: false, reused: true, exhausted: false });
    const restoredView = JSON.parse(backToFirst.content[0].text) as EmptyCatalogView;
    expect(restoredView.results[0].semantic_suggestions).toEqual(view.results[0].semantic_suggestions);
    f.messages.push({ role: "user", content: "重新查询", timestamp: 1 });
    await f.call("metric_search", { keywords: ["分红"], page_size: 30 });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(2);
  });

  it.each([12, 30])("语义服务暂不可用后允许恢复，不复用零命中故障页（page_size=%s）", async (pageSize) => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValueOnce({
      items: [], total: 0, page: 1, page_size: 12, has_more: false, semantic_suggestions: [],
      semantic_retrieval: { status: "unavailable", notice: "语义推荐暂不可用" },
    }).mockResolvedValueOnce({
      items: [], total: 0, page: 1, page_size: pageSize, has_more: false,
      semantic_suggestions: [{ code: "S1", name: "恢复后的建议", match_type: "semantic" }],
      semantic_retrieval: { status: "succeeded" },
    });
    const unavailable = await f.call("metric_search", { keywords: ["分红"] });
    expect(JSON.parse(unavailable.content[0].text)).not.toHaveProperty("results.0.search_notice");
    const recovered = await f.call("metric_search", { keywords: ["分红"], page_size: pageSize });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(2);
    expect(JSON.parse(recovered.content[0].text)).toMatchObject({ results: [{
      semantic_retrieval: { status: "succeeded" }, semantic_suggestions: [{ code: "S1" }],
    }] });
    expect(recovered.details.no_new_evidence).not.toBe(true);
  });

  it("词法零命中但语义建议满页时，扩大页大小仍返回新建议", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValueOnce({
      items: [], total: 0, page: 1, page_size: 1, has_more: false,
      semantic_suggestions: [{ code: "S1", name: "建议一", match_type: "semantic" }],
      semantic_retrieval: { status: "succeeded" },
    }).mockResolvedValueOnce({
      items: [], total: 0, page: 1, page_size: 30, has_more: false,
      semantic_suggestions: [{ code: "S1", name: "建议一", match_type: "semantic" },
        { code: "S2", name: "建议二", match_type: "semantic" }],
      semantic_retrieval: { status: "succeeded" },
    });
    await f.call("metric_search", { keywords: ["分红"], page_size: 1 });
    const expanded = await f.call("metric_search", { keywords: ["分红"], page_size: 30 });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(2);
    expect(JSON.parse(expanded.content[0].text)).toMatchObject({ results: [{
      page_size: 30, semantic_suggestions: [{ code: "S1" }, { code: "S2" }],
    }] });
    expect(expanded.details.no_new_evidence).not.toBe(true);
  });

  it("缓存与耗尽混合批没有新增证据，新关键词仍正常返回", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockImplementation((keyword, page, pageSize) => Promise.resolve({
      items: [keyword === "利润" ? secondDescriptor : descriptor],
      total: keyword === "收入" ? 20 : 13, page, page_size: pageSize, has_more: false,
    }));
    await f.call("metric_search", { keywords: ["余额", "收入"], page: 2 });
    await f.call("metric_search", { keywords: ["收入"], page: 4, page_size: 6 });
    const mixed = await f.call("metric_search", { keywords: ["余额", "收入"], page: 4, page_size: 6 });
    expect(mixed.details).toMatchObject({ no_new_evidence: true,
      search_summary: { candidate_count: 1, has_more: false, reused: false, exhausted: false } });
    const mixedView = JSON.parse(mixed.content[0].text) as { results: unknown[] };
    expect(mixedView.results).toMatchObject([
      { keyword: "余额", pagination_status: "exhausted", no_new_evidence: true }, { keyword: "收入", reused: true },
    ]);
    const exhausted = await f.call("metric_search", { keywords: ["余额", "收入"], page: 5, page_size: 6 });
    expect(exhausted.details).toMatchObject({ no_new_evidence: true,
      search_summary: { candidate_count: 0, has_more: false, reused: false, exhausted: true } });
    const fresh = await f.call("metric_search", { keywords: ["余额", "利润"], page: 5, page_size: 6 });
    expect(fresh.details.no_new_evidence).not.toBe(true);
    expect(fresh.details.search_summary).toEqual({ candidate_count: 1, has_more: false, reused: false, exhausted: false });
  });

  it("检索摘要按本次正式候选去重，不计语义建议或累计旧候选", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockImplementation((keyword, page, pageSize) => Promise.resolve({
      items: [descriptor, ...(keyword === "收入" ? [secondDescriptor] : []),
        { code: "S1", name: "建议", match_type: "semantic" }],
      total: 30, page, page_size: pageSize, has_more: true,
    }));
    const result = await f.call("metric_search", { keywords: ["余额", "收入"] });
    expect(result.details.search_summary).toEqual({ candidate_count: 2, has_more: true, reused: false, exhausted: false });
    const repeated = await f.call("metric_search", { keywords: ["余额"] });
    expect(repeated.details.search_summary).toEqual({ candidate_count: 1, has_more: true, reused: true, exhausted: false });
  });

  it("新检索词只返回已展示候选时提示核对口径，允许升级匹配、另查指标和直接取数", async () => {
    const f = fixture();
    const page = (items: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
      items, total: items.length, page: 1, page_size: 12, has_more: false, ...extra,
    });
    const hit = (match_type: string) => ({...descriptor, match_type});
    f.backend.analysisCatalog
      .mockResolvedValueOnce(page([hit("lexical")]))
      .mockResolvedValueOnce(page([hit("lexical")]))
      .mockResolvedValueOnce(page([hit("exact")]))
      .mockResolvedValueOnce(page([hit("contains")]))
      .mockResolvedValueOnce(page([{...secondDescriptor, match_type: "exact"}]))
      .mockResolvedValueOnce(page([hit("contains"), {...secondDescriptor, match_type: "exact"}]));
    const run = (keyword: string) => f.call("metric_search", {keywords: [keyword]});
    expect((await run("民营企业 户数")).details.no_new_evidence).not.toBe(true);
    const duplicate = await run("民营企业 客户数");
    expect(duplicate.details).toMatchObject({no_new_evidence: true, search_summary: {candidate_count: 1, reused: false}});
    const view: unknown = JSON.parse(duplicate.content[0].text);
    expect(view).toMatchObject({results: [{matches: [{binding_ref: "k1", match_type: "lexical"}]}]});
    expect(view).toHaveProperty("results.0.search_notice", expect.stringContaining("已展示"));
    expect((await run("正式名称")).details.no_new_evidence).not.toBe(true);
    expect((await run("较宽口径")).details.no_new_evidence).toBe(true);
    expect((await run("其他指标")).details.no_new_evidence).not.toBe(true);
    expect((await run("两个指标")).details.no_new_evidence).toBe(true);
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(6);
    expect((await f.call("metric_query", query)).isError).not.toBe(true);
  });

  it("首页换词重复正式候选和关联线索时提示取数，仍能翻页、升级匹配和发现新分项", async () => {
    const f = fixture();
    const related = {related_metrics: [secondDescriptor],
      relations: [{id: "r1", parent: "M1", children: ["M2"]}]};
    const first = {items: [{...descriptor, match_type: "lexical"}], page: 1, page_size: 1,
      total: 2, has_more: true, ...related};
    const search = (keyword: string, page = 1) => f.call("metric_search", {keywords: [keyword], page, page_size: 1});
    f.backend.analysisCatalog.mockResolvedValue(first);
    expect((await search("测试余额")).details.repeated_candidate_page).toBeUndefined();
    const duplicate = await search("余额比较");
    expect(duplicate.details.repeated_candidate_page).toBe(true);
    expect(duplicate.details.no_new_evidence).not.toBe(true);
    expect(JSON.parse(duplicate.content[0].text)).toMatchObject({
      search_notice: expect.stringContaining("metric_query"),
      results: [{next_page: 2, matches: [{binding_ref: "k1"}]}],
    });
    f.backend.analysisCatalog.mockResolvedValueOnce({...first, topic_hints: [{name: "新增分析方法"}]});
    expect((await search("余额的其他口径")).details.repeated_candidate_page).toBeUndefined();
    f.backend.analysisCatalog.mockResolvedValueOnce({...first, items: [{...descriptor, match_type: "exact"}]});
    expect((await search("正式指标名称")).details.repeated_candidate_page).toBeUndefined();
    f.backend.analysisCatalog.mockResolvedValueOnce({...first, page: 2, has_more: false,
      items: [{...secondDescriptor, match_type: "lexical"}]});
    expect((await search("余额比较", 2)).details.repeated_candidate_page).toBeUndefined();
    expect((await f.call("metric_query", query)).isError).not.toBe(true);
  });

  it("新词只看过末页或混合批仍有新候选时，不能把整批当作已展示", async () => {
    const f = fixture();
    const seen = {...descriptor, match_type:"lexical"};
    const first = {items:[seen], page:1, page_size:1, total:1, has_more:false};
    f.backend.analysisCatalog.mockResolvedValueOnce(first);
    await f.call("metric_search", {keywords:["原词"], page_size:1});
    f.backend.analysisCatalog.mockResolvedValueOnce({...first, page:2, total:2});
    const lastOnly = await f.call("metric_search", {keywords:["未读首页"], page:2, page_size:1});
    expect(lastOnly.details.no_new_evidence).not.toBe(true);
    f.backend.analysisCatalog.mockResolvedValueOnce(first)
      .mockResolvedValueOnce({...first, items:[{...secondDescriptor, match_type:"exact"}]});
    const mixed = await f.call("metric_search", {keywords:["同义词","另一个新指标"], page_size:1});
    expect(mixed.details.no_new_evidence).not.toBe(true);
    const view: unknown = JSON.parse(mixed.content[0].text);
    expect(view).toHaveProperty("results.0.search_notice", expect.stringContaining("已展示"));
    expect(view).toHaveProperty("results.1.keyword", "另一个新指标");
    expect(view).not.toHaveProperty("results.1.search_notice");
  });

  it("候选重复但有未查页、语义建议、关系、服务异常或正式版本变化时保留进展", async () => {
    const f = fixture();
    const base = {items: [{...descriptor, match_type:"lexical"}], page:1, page_size:12,total:1,has_more:false};
    f.backend.analysisCatalog.mockResolvedValueOnce(base);
    await f.call("metric_search", {keywords:["原词"]});
    for (const [i, extra] of [
      {has_more:true,total:13}, {semantic_suggestions:[{code:"S2", name:"建议二"}]},
      {related_metrics:[secondDescriptor]}, {semantic_retrieval:{status:"unavailable"}},
      {items:[{...descriptor, binding_ref:"signed:M1:v2", match_type:"lexical"}]},
    ].entries()) {
      f.backend.analysisCatalog.mockResolvedValueOnce({...base, ...extra});
      const result = await f.call("metric_search", {keywords:[`其他表达${i}`]});
      expect(result.details.no_new_evidence).not.toBe(true);
    }
  });
  it("同轮重复目录页复用原候选、关系和分页，仍允许直接取数", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValue({
      items: [{ ...descriptor, match_type: "exact", description: "期末余额" }],
      total: 13, page: 1, page_size: 12, has_more: true,
      semantic_suggestions: [{ code: "S1", name: "相关建议", match_type: "semantic" }],
      relations: [{ id: "relation-1", parent: "M1", children: ["M2"], usage: "navigation_only" }],
      related_metrics: [secondDescriptor],
    });
    const first = await f.call("metric_search", { keywords: ["余额"] });
    const repeated = await f.call("metric_search", { keywords: [" 余额 "], page: 1, page_size: 12 });
    const firstView = JSON.parse(first.content[0].text) as { results: Record<string, unknown>[] };
    const repeatedView = JSON.parse(repeated.content[0].text) as { results: Record<string, unknown>[] };
    expect(repeatedView).toMatchObject({
      reused: true, no_new_evidence: true,
      items: [{ code: "M1", binding_ref: "k1", description: "期末余额" }],
      results: [{ keyword: "余额", page: 1, has_more: true, next_page: 2,
        matches: [{ binding_ref: "k1", match_type: "exact" }] }],
    });
    expect(repeatedView.results[0]?.relations).toEqual(firstView.results[0]?.relations);
    expect(repeatedView.results[0]?.related_metrics).toEqual(firstView.results[0]?.related_metrics);
    expect(repeatedView.results[0]?.semantic_suggestions).toEqual(firstView.results[0]?.semantic_suggestions);
    const again = await f.call("metric_search", { keywords: ["余额"] });
    expect(JSON.parse(again.content[0].text)).toMatchObject({
      reused: true, items: [{ code: "M1", binding_ref: "k1", description: "期末余额" }],
      results: [{ matches: [{ binding_ref: "k1" }] }],
    });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(1);
    expect(repeated.isError).not.toBe(true);
    expect(inquiryToolAdmission(f.messages, "metric_query", query)).toBeUndefined();
    await f.call("metric_query", query);
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      plan: { steps: [{ metric_refs: ["signed:M1"] }] },
    });
  });

  it("混合检索只访问尚未读取的词或页面，恢复回合仍保留原短引用", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockImplementation((keyword, page, pageSize) => Promise.resolve({
      items: [keyword === "余额" ? descriptor : secondDescriptor],
      total: 30, page, page_size: pageSize, has_more: true,
    }));
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_search", { keywords: ["余额", "收入"] });
    await f.call("metric_search", { keywords: ["余额"], page: 2 });
    await f.call("metric_search", { keywords: ["余额"], page_size: 6 });
    expect(f.backend.analysisCatalog.mock.calls.map(([word, page, size]) => [word, page, size])).toEqual([
      ["余额", 1, 12], ["收入", 1, 12], ["余额", 2, 12], ["余额", 1, 6],
    ]);
    const restored = fixture(f.messages);
    const repeated = await restored.call("metric_search", { keywords: ["余额"], page: 2 });
    expect(JSON.parse(repeated.content[0].text)).toMatchObject({
      reused: true, items: [{ code: "M1", binding_ref: "k1" }], results: [{ page: 2 }],
    });
    expect(restored.backend.analysisCatalog).not.toHaveBeenCalled();
    await restored.call("metric_query", query);
    expect(restored.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      plan: { steps: [{ metric_refs: ["signed:M1"] }] },
    });
  });

  it("新发现的正式定义版本变化时不复用旧目录页", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValueOnce({
      items: [descriptor], total: 1, page: 1, page_size: 12, has_more: false,
    });
    await f.call("metric_search", { keywords: ["余额"] });
    f.backend.analysisCatalog.mockResolvedValue({
      items: [{ ...descriptor, binding_ref: "signed:M1-new", description: "已修正口径" }],
      total: 1, page: 1, page_size: 12, has_more: false,
    });
    await f.call("metric_search", { keywords: ["存款余额"] });
    const refreshed = await f.call("metric_search", { keywords: ["余额"] });
    expect(JSON.parse(refreshed.content[0].text)).toMatchObject({
      items: [{ binding_ref: "k2", description: "已修正口径" }],
    });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(3);
  });

  it("失败的目录请求允许原条件重试，不作为成功页面复用", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockRejectedValueOnce(new BackendApiError(503, "暂不可用", "UNAVAILABLE"));
    expect(await f.call("metric_search", { keywords: ["余额"] })).toMatchObject({
      isError: true, details: {code: "ANALYSIS_CATALOG_UNAVAILABLE"},
    });
    const retried = await f.call("metric_search", { keywords: ["余额"] });
    expect(JSON.parse(retried.content[0].text)).toMatchObject({ items: [{ code: "M1", binding_ref: "k1" }] });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(2);
  });

  it("同批新关键词发现口径更新后，旧关键词页重新检索并统一正式引用", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValueOnce({
      items: [descriptor], total: 1, page: 1, page_size: 12, has_more: false,
    });
    await f.call("metric_search", { keywords: ["余额"] });
    f.backend.analysisCatalog.mockResolvedValue({
      items: [{ ...descriptor, binding_ref: "signed:M1-new", description: "新版口径" }],
      total: 1, page: 1, page_size: 12, has_more: false,
    });
    const refreshed = await f.call("metric_search", { keywords: ["余额", "存款余额"] });
    expect(JSON.parse(refreshed.content[0].text)).toMatchObject({
      items: [{ code: "M1", binding_ref: "k2", description: "新版口径" }],
      results: [
        { keyword: "余额", matches: [{ binding_ref: "k2" }] },
        { keyword: "存款余额", matches: [{ binding_ref: "k2" }] },
      ],
    });
    const repeated = await f.call("metric_search", { keywords: ["余额"] });
    expect(JSON.parse(repeated.content[0].text)).toMatchObject({
      reused: true, items: [{ code: "M1", binding_ref: "k2", description: "新版口径" }],
    });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(3);
  });

  it("已到末页不再访问空页，保留已有候选和取数能力", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValue({
      items: [{ ...descriptor, match_type: "exact", methods: ["observe", "ranking"] }],
      total: 46,
      page: 4,
      page_size: 12,
      has_more: false,
    });
    await f.call("metric_search", { keywords: ["余额"], page: 4 });
    for (const page of [5, 12]) {
      f.messages.push({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: `call-${f.messages.length + 1}`,
            name: "metric_search",
            arguments: { keywords: ["余额"], page },
          },
        ],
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
      });
      const result = await f.call("metric_search", { keywords: ["余额"], page });
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        results: [
          {
            keyword: "余额",
            page,
            has_more: false,
            pagination_status: "exhausted",
            next_page: null,
          },
        ],
        existing_candidates: [
          expect.objectContaining({
            binding_ref: "k1",
            code: "M1",
            methods: ["observe", "ranking"],
          }),
        ],
      });
    }
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(1);
    expect(inquiryToolAdmission(f.messages, "metric_query")).toBeUndefined();
    expect(
      inquiryPayload({ tools: [{ name: "metric_search" }, { name: "metric_query" }] }, f.messages)
        .tools,
    ).toEqual([{ name: "metric_search" }, { name: "metric_query" }]);
    await f.call("metric_query", query);
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      org_codes: ["3200"],
      plan: { steps: [expect.objectContaining({ metric_refs: ["signed:M1"] })] },
    });
  });

  it("正常翻页和混合关键词不受另一关键词末页影响", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockImplementation((keyword, page, pageSize) =>
      Promise.resolve({
        items: [descriptor],
        total: keyword === "余额" ? 1 : 25,
        page,
        page_size: pageSize,
        has_more: keyword !== "余额" && (page ?? 1) < 3,
      }),
    );
    await f.call("metric_search", { keywords: ["余额", "利润"], page: 1 });
    await f.call("metric_search", { keywords: ["余额", "利润", "收入"], page: 2 });
    expect(f.backend.analysisCatalog.mock.calls.map(([keyword, page]) => [keyword, page])).toEqual([
      ["余额", 1],
      ["利润", 1],
      ["利润", 2],
      ["收入", 2],
    ]);
  });

  it("改变每页数量按已知总量判断，允许仍有数据的页面及新一轮检索", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockImplementation((_keyword, page, pageSize) =>
      Promise.resolve({
        items: [descriptor],
        total: 20,
        page,
        page_size: pageSize,
        has_more: (page ?? 1) * (pageSize ?? 12) < 20,
      }),
    );
    await f.call("metric_search", { keywords: ["余额"], page: 2, page_size: 12 });
    await f.call("metric_search", { keywords: ["余额"], page: 3, page_size: 6 });
    await f.call("metric_search", { keywords: ["余额"], page: 3, page_size: 12 });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(2);
    f.messages.push({ role: "user", content: "换个问题", timestamp: 1 });
    await f.call("metric_search", { keywords: ["余额"], page: 3, page_size: 12 });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(3);
  });

  it("零命中终止后续页，缺分页元数据不能推定检索结束", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValueOnce({
      items: [],
      total: 0,
      page: 1,
      page_size: 12,
      has_more: false,
    });
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_search", { keywords: ["余额"], page: 2 });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(1);
    await f.call("metric_search", { keywords: ["利润"] });
    await f.call("metric_search", { keywords: ["利润"], page: 2 });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(3);
  });

  it("精确候选口径完整时可在目录未翻完前查询和排名，不另搜排名指标", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValue({
      items: [
        {
          ...descriptor,
          match_type: "exact",
          description: "期末余额",
          methods: ["observe", "ranking"],
        },
      ],
      total: 46,
      page: 1,
      page_size: 12,
      has_more: true,
    });
    const result = await f.call("metric_search", { keywords: ["余额"] });
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      results: [{ next_page: 2, has_more: true }],
    });
    await f.call("metric_query", {
      ...query,
      method: "ranking",
      scope: "all_banks",
      org_names: undefined,
    });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(1);
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      organization_scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
      scope_fingerprint: "scope-token",
      org_codes: [],
      plan: { steps: [expect.objectContaining({ method: "ranking", metric_refs: ["signed:M1"] })] },
    });
  });

  it.each(["k1","M1","k2","unknown","mixed","criteria"])(
    "单指标排名重复指定同一排名轴应合并，异轴和筛选条件不能丢弃 %s",async rank => {
      const f = fixture();
      f.backend.analysisCatalog.mockResolvedValue({items:[descriptor,secondDescriptor],total:2});
      await f.call("metric_search",{keywords:["余额","费用"]});
      const result = await f.call("metric_query",{...query, method:"ranking", top_n:1, position:"bottom",
        metric_refs:rank === "mixed" ? ["k1","k2"] : ["k1"],
        rank_by:["mixed","criteria"].includes(rank) ? "k1" : rank,
        ...(rank === "criteria" ? {criteria:[{metric_ref:"k1", operator:"gt", value:"0", unit:"元"}]} : {})});
      if (rank === "k1" || rank === "M1") {
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[
          {method:"ranking",metric_refs:["signed:M1"]},
        ]}});
      } else {
        expect(result.isError).toBe(true);
        expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      }
    });

  it("正常翻页保留该词先前精确候选及口径，恢复请求仍使用正式签名", async () => {
    const f = fixture();
    const candidate = {
      ...descriptor,
      match_type: "exact",
      description: "期末余额",
      limitations: ["非日均"],
    };
    f.backend.analysisCatalog.mockResolvedValue({
      items: [candidate],
      total: 13,
      page: 1,
      page_size: 12,
      has_more: true,
    });
    await f.call("metric_search", { keywords: ["余额"] });
    const restored = fixture(f.messages);
    restored.backend.analysisCatalog.mockResolvedValue({
      items: [secondDescriptor],
      total: 13,
      page: 2,
      page_size: 12,
      has_more: false,
    });
    const result = await restored.call("metric_search", { keywords: ["余额"], page: 2 });
    const view = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expect(view.existing_candidates).toEqual([
      expect.objectContaining({
        code: "M1",
        binding_ref: "k1",
        description: "期末余额",
        limitations: ["非日均"],
      }),
    ]);
    expect(restored.backend.analysisExecute).not.toHaveBeenCalled();
    const blocked = fixture(restored.messages);
    await blocked.call("metric_search", { keywords: ["余额"], page: 3 });
    expect(blocked.backend.analysisCatalog).not.toHaveBeenCalled();
    await blocked.call("metric_query", query);
    expect(blocked.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      plan: { steps: [expect.objectContaining({ metric_refs: ["signed:M1"] })] },
    });
  });

  it("新一轮重新检索第一页后使用新的总量，不沿用旧末页拦截", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValueOnce({
      items: [descriptor],
      total: 1,
      page: 1,
      page_size: 12,
      has_more: false,
    });
    await f.call("metric_search", { keywords: ["余额"] });
    f.messages.push({ role: "user", content: "重新查余额", timestamp: 1 });
    f.backend.analysisCatalog.mockResolvedValue({
      items: [descriptor],
      total: 25,
      page: 1,
      page_size: 12,
      has_more: true,
    });
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_search", { keywords: ["余额"], page: 2 });
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(3);
  });
});

describe("同轮完整 observe 来源的指标子集复用", () => {
  async function queried(
    options: { latest?: boolean; complete?: boolean; cohort?: boolean; unknownEncoding?: boolean } = {},
  ) {
    const f = fixture();
    const descriptors = [
      descriptor,
      secondDescriptor,
      {
        ...descriptor,
        code: "M3",
        name: "测试费用率",
        binding_ref: "signed:M3",
        unit: options.unknownEncoding ? "%" : "元",
      },
    ];
    f.backend.analysisCatalog.mockResolvedValue({ items: descriptors });
    if (options.latest)
      f.resolveDate.mockResolvedValue({ status: "resolved", value: { preset: "latest" } });
    f.backend.analysisExecute.mockImplementation((payload, key) => {
      const plan = payload.plan as { steps: Array<{ metric_refs: string[] }> };
      const refs = plan.steps.flatMap((step) => step.metric_refs);
      const metrics = descriptors.filter((item) => refs.includes(item.binding_ref));
      return Promise.resolve(
        evidence({
          plan,
          run_ref: `analysis:${key}`,
          complete: options.complete ?? true,
          metric_descriptors: metrics,
          evidence_items: metrics.map((item) => ({
            ref: `fact:${item.code}`,
            type: "fact",
            metric_code: item.code,
            org_code: "3200",
            date: "2026-07-31",
            unit: item.unit,
            value: "100",
            display: `100${item.unit}`,
          })),
        }),
      );
    });
    await f.call("metric_search", { keywords: ["费用"] });
    const input = {
      ...query,
      metric_refs: ["k1", "k2", "k3"],
      date: options.latest ? "latest" : "2026-07-31",
      ...(options.cohort ? { scope: "all_banks", org_names: undefined } : {}),
    };
    const first = await f.call("metric_query", input);
    return { ...f, first, input };
  }

  it.each([false, true])("完整批次后只查其中一个指标复用原来源，latest=%s", async (latest) => {
    const f = await queried({ latest });
    const original = structuredClone(currentTurnEvidence(f.messages));
    const repeated = await f.call("metric_query", { ...f.input, metric_refs: ["k3"] });
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    expect(repeated.details).toMatchObject({
      kind: "inquiry_query_reuse",
      reused: true,
      no_new_evidence: true,
      evidence_ref: "e1",
      run_ref: f.first.details.run_ref,
      requested_metric_codes: ["M3"],
      source_metric_codes: ["M1", "M2", "M3"],
    });
    const view: unknown = JSON.parse(repeated.content[0].text);
    expect(view).toMatchObject({
      kind: "inquiry_query_reuse",
      evidence_ref: "e1",
      no_new_evidence: true,
      requested_metric_codes: ["M3"],
      source_metric_codes: ["M1", "M2", "M3"],
    });
    expect(view).toHaveProperty("tables.2.metric_code", "M3");
    expect(view).toHaveProperty("tables.2.rows.0", ["e1.v3", "3200", "100元"]);
    expect(view).not.toHaveProperty("notice", expect.stringMatching(/profiles|focus/u));
    expect(currentTurnEvidence(f.messages)).toEqual(original);
    const originalView: unknown = JSON.parse(f.first.content[0].text);
    expect(originalView).toHaveProperty("tables.2.metric_code", "M3");
    expect(originalView).toHaveProperty("tables.2.rows.0", ["e1.v3", "3200", "100元"]);
  });

  it("追加同日同范围指标只查缺项，补查失败保留已完成来源，重试后不再取数", async () => {
    const f = await queried();
    const fourth = {...descriptor, code: "M4", name: "测试客户", binding_ref: "signed:M4"};
    f.backend.analysisCatalog.mockResolvedValue({items: [fourth]});
    await f.call("metric_search", {keywords: ["测试客户"]});
    f.backend.analysisExecute.mockRejectedValueOnce(new BackendApiError(503, "查询失败"))
      .mockImplementationOnce(payload => Promise.resolve(evidence({
        run_ref: "extra", plan: payload.plan, complete: true, metric_descriptors: [fourth],
        evidence_items: [], rows: [],
      })));
    const input = {...f.input, metric_refs: ["M3", "M4"]};
    const partial = await f.call("metric_query", input);
    expect(f.backend.analysisExecute.mock.calls[1]?.[0]).toMatchObject({plan: {steps: [{metric_refs: ["signed:M4"]}]}});
    expect(partial.details).toMatchObject({status: "partial", query_progress: {
      completed_metric_codes: ["M3"], pending_metric_codes: ["M4"],
    }});
    const retry = await f.call("metric_query", input);
    expect(f.backend.analysisExecute.mock.calls[2]?.[0]).toMatchObject({plan: {steps: [{metric_refs: ["signed:M4"]}]}});
    expect(retry.details).toMatchObject({status: "succeeded", query_progress: {
      completed_metric_codes: ["M3", "M4"], pending_metric_codes: [],
    }});
    expect((await f.call("metric_query", input)).details).toMatchObject({
      no_new_evidence: true, inquiry_primary_run_refs: [f.first.details.run_ref, "extra"],
    });
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(3);
  });

  it.each(["partial", "failed", "not_executed"])("组合补查不能把执行状态 %s 的单批当作完成，正常缺数则复用", async status => {
    const f = await queried();
    const extra = {...descriptor, code: "M4", name: "客户", binding_ref: "signed:M4"};
    f.backend.analysisCatalog.mockResolvedValue({items: [extra]});
    await f.call("metric_search", {keywords: ["客户"]});
    const receipt = (plan: unknown, state: string) => evidence({
      plan, run_ref: "run:" + state, complete: false, query_execution: {status: state},
      metric_descriptors: [extra], evidence_items: [], rows: [],
      ...(state === "completed" ? {data_availability: {status: "no_records"}} : {}),
    });
    f.backend.analysisExecute.mockImplementationOnce(payload => Promise.resolve(receipt(payload.plan, status)))
      .mockImplementationOnce(payload => Promise.resolve(receipt(payload.plan, status)))
      .mockImplementationOnce(payload => Promise.resolve(receipt(payload.plan, "completed")));
    await f.call("metric_query", {...f.input, metric_refs: ["M4"]});
    const input = {...f.input, metric_refs: ["M3", "M4"]};
    const pending = await f.call("metric_query", input);
    expect(pending.details).toMatchObject({status: "partial", query_progress: {
      completed_metric_codes: ["M3"], pending_metric_codes: ["M4"],
    }});
    const recovered = await f.call("metric_query", input);
    expect(recovered.details).toMatchObject({status: "succeeded", query_progress: {
      completed_metric_codes: ["M3", "M4"], pending_metric_codes: [],
    }});
    expect((await f.call("metric_query", input)).details.no_new_evidence).toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(4);
    for (const [payload] of f.backend.analysisExecute.mock.calls.slice(1))
      expect(payload.plan).toMatchObject({steps: [{metric_refs: ["signed:M4"]}]});
  });

  it("普通子集复用保留未知比例编码的限制，不把已得数值当作缺数", async () => {
    const f = await queried({ unknownEncoding: true });
    const result = await f.call("metric_query", { ...f.input, metric_refs: ["k3"] });
    const view: unknown = JSON.parse(result.content[0].text);
    expect(view).toMatchObject({
      kind: "inquiry_query_reuse",
      evidence_ref: "e1",
      run_ref: f.first.details.run_ref,
      no_new_evidence: true,
      requested_metric_codes: ["M3"],
      source_metric_codes: ["M1", "M2", "M3"],
      unavailable_metrics: [
        {
          metric_code: "M3",
          reason: "unknown_percentage_encoding",
          data_status: "present",
          org_codes: ["3200"],
          date: "2026-07-31",
        },
      ],
    });
    expect(view).toHaveProperty(
      "tables",
      expect.arrayContaining([
        expect.objectContaining({ metric_code: "M2", rows: [["e1.v2", "3200", "100元"]] }),
      ]),
    );
    expect(view).not.toHaveProperty(
      "tables",
      expect.arrayContaining([expect.objectContaining({ metric_code: "M3" })]),
    );
    expect(view).not.toHaveProperty("notice", expect.stringMatching(/profiles|focus/u));
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    expect(currentTurnEvidence(f.messages)).toHaveLength(1);
  });

  it("部分失败的主题不能凭旧完成标记覆盖后续查询", async () => {
    const f = await queried();
    f.first.details.topic_execution = {completed: true, completed_metric_codes: ["M1","M2","M3"]};
    f.first.details.query_execution = {status: "partial", failed_queries: 1};
    await f.call("metric_query", {...f.input, metric_refs: ["k3"]});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it("已封存失败执行允许一次独立重试，后续成功可复用", async () => {
    const f = await queried();
    f.first.details.query_execution = {status: "failed", failed_queries: 1};
    await f.call("metric_query", f.input);
    await f.call("metric_query", f.input);
    const keys = f.backend.analysisExecute.mock.calls.map(call => call[1]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("主题来源的子集复用仍使用已有概览及按需读取明细", async () => {
    const f = await queried();
    f.first.details.topic_execution = {
      completed: true,
      completed_metric_codes: ["M1", "M2", "M3"],
    };
    const result = await f.call("metric_query", { ...f.input, metric_refs: ["k3"] });
    const view: unknown = JSON.parse(result.content[0].text);
    expect(view).toMatchObject({
      kind: "inquiry_query_reuse",
      evidence_ref: "e1",
      run_ref: f.first.details.run_ref,
      no_new_evidence: true,
      requested_metric_codes: ["M3"],
      source_metric_codes: ["M1", "M2", "M3"],
      topic_execution: { completed: true },
    });
    expect(view).toHaveProperty("notice", expect.stringContaining("focus"));
    expect(view).not.toHaveProperty("tables");
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    expect(currentTurnEvidence(f.messages)).toHaveLength(1);
  });

  it.each(["method", "organization", "date", "operation", "actor", "session"])(
    "%s 改变后不能借用原完整批次",
    async (change) => {
      const f = await queried();
      const input = { ...f.input, metric_refs: ["k3"] };
      if (change === "method") Object.assign(input, { method: "compare", comparisons: ["mom"] });
      if (change === "organization") input.org_names = ["3201"];
      if (change === "date") {
        input.date = "2026-06-30";
        f.resolveDate.mockResolvedValue({
          status: "resolved",
          value: { start: "2026-06-30", end: "2026-06-30" },
        });
      }
      if (change === "operation") f.request.operationId = "op-2";
      if (change === "actor") f.request.actor = { ...f.request.actor, id: "user-2" };
      if (change === "session") f.request.sessionId = "session-2";
      const result = await f.call("metric_query", input);
      expect(result.details.kind).toBe("analysis_evidence");
      expect(result.details).not.toHaveProperty("reused");
      expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
    },
  );

  it("授权机构集合指纹改变后仍需重新查询", async () => {
    const f = await queried({ cohort: true });
    f.backend.resolveOrganizationScope.mockResolvedValue({
      status: "resolved",
      value: {
        codes: ["3200", "3201"],
        names: ["测试机构", "测试分行"],
        scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
        scope_fingerprint: "changed-token",
      },
    });
    const result = await f.call("metric_query", { ...f.input, metric_refs: ["k3"] });
    expect(result.details.kind).toBe("analysis_evidence");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it.each(["failed", "partial"])("完整性标记不能覆盖 %s 的查询执行状态", async status => {
    const f = await queried();
    f.first.details.query_execution = {status};
    const result = await f.call("metric_query", {...f.input, metric_refs: ["k3"]});
    expect(result.details.kind).toBe("analysis_evidence");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it("未完成来源不能当作已完成的子集查询", async () => {
    const f = await queried({ complete: false });
    const result = await f.call("metric_query", { ...f.input, metric_refs: ["k3"] });
    expect(result.details.kind).toBe("analysis_evidence");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });
});

describe("同轮已知元数据阻塞跨方法复用", () => {
  async function blocked(unit = "%", value: unknown = "0.125") {
    const f = fixture();
    const metrics = [{...descriptor, unit}, secondDescriptor];
    f.backend.analysisCatalog.mockResolvedValue({items: metrics});
    f.backend.analysisExecute.mockImplementation((payload, key) => {
      const plan = payload.plan as {steps: Array<{metric_refs: string[]}>};
      const selected = metrics.filter(metric => plan.steps.some(step => step.metric_refs.includes(metric.binding_ref)));
      return Promise.resolve(evidence({plan, run_ref: `analysis:${key}`, complete: true,
        metric_descriptors: selected,
        evidence_items: selected.map(metric => ({ref: `fact:${metric.code}`, type: "fact", metric_code: metric.code,
          org_code: "3200", date: "2026-07-31", unit: metric.unit, value, display: "口径待确认"}))}));
    });
    await f.call("metric_search", {keywords: ["余额"]});
    const input = {...query, date: "2026-07-31"};
    const first = await f.call("metric_query", input);
    return {...f, input, first};
  }

  it.each(["trend", "ranking", "compare"])("%s 不能修复已确认缺失的百分比编码，沿用原来源和原因", async method => {
    const f = await blocked();
    const original = structuredClone(currentTurnEvidence(f.messages));
    const result = await f.call("metric_query", {...f.input, method, ...(method === "compare" ? {comparisons: ["mom"]} : {})});
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    expect(result.details).toMatchObject({kind: "inquiry_query_reuse", evidence_ref: "e1", no_new_evidence: true,
      metadata_blockers: [{metric_code: "M1", reason: "unknown_percentage_encoding"}]});
    expect(JSON.parse(result.content[0].text)).toMatchObject({unavailable_metrics: [{data_status: "present"}],
      metadata_blockers: [{metric_code: "M1", reason: "unknown_percentage_encoding"}]});
    const view = JSON.parse(result.content[0].text);
    expect(view.tables).toEqual([]);
    expect(view.unavailable_metrics[0].raw_rows).toEqual([{ref: "e1.v1", org_code: "3200", value: "0.125"}]);
    expect(currentTurnEvidence(f.messages)).toEqual(original);
    expect(f.resolveOrganizations).toHaveBeenCalledTimes(2);
    expect(f.resolveDate).toHaveBeenCalledTimes(2);
  });

  it("缺少单位的零值也沿用 typed 原因", async () => {
    const f = await blocked("", "0");
    const result = await f.call("metric_query", {...f.input, method: "ranking"});
    expect(result.details).toHaveProperty("metadata_blockers", [{metric_code: "M1", reason: "unknown_unit"}]);
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
  });

  it("混合批只跳过已知受阻指标，新的指标仍真实执行", async () => {
    const f = await blocked();
    const result = await f.call("metric_query", {...f.input, metric_refs: ["k1", "k2"], method: "ranking"});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
    expect(f.backend.analysisExecute.mock.calls[1]?.[0]).toMatchObject({plan: {steps: [{metric_refs: ["signed:M2"]}]}});
    expect(result.details).toMatchObject({kind: "semantic_results", query_progress: {completed_metric_codes: ["M1", "M2"]}});
    expect(JSON.parse(result.content[0].text)).toMatchObject({results: [{kind: "inquiry_query_reuse", evidence_ref: "e1",
      metadata_blockers: [{metric_code: "M1", reason: "unknown_percentage_encoding"}]}, {evidence_ref: "e2"}]});
    expect(currentTurnEvidence(f.messages)).toHaveLength(2);
  });

  it.each([null, "", "not-a-number"])("原始值 %s 不构成元数据阻塞证据", async value => {
    const f = await blocked("%", value);
    const result = await f.call("metric_query", {...f.input, method: "trend"});
    expect(result.details.kind).toBe("analysis_evidence");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it("同一指标有可用事实时不能把整个指标跳过", async () => {
    const f = await blocked();
    const atoms = f.first.details.evidence_items as Array<Record<string, unknown>>;
    atoms.push({...atoms[0], ref: "fact:valid", value_encoding: "ratio"});
    await f.call("metric_query", {...f.input, method: "trend"});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it.each(["organization", "date", "operation", "actor", "session", "binding"])("%s 改变后不沿用旧阻塞", async change => {
    const f = await blocked();
    const input = {...f.input, method: "trend"};
    if (change === "organization") input.org_names = ["3201"];
    if (change === "date") {
      input.date = "2026-06-30";
      f.resolveDate.mockResolvedValue({status: "resolved", value: {start: "2026-06-30", end: "2026-06-30"}});
    }
    if (change === "operation") f.request.operationId = "op-2";
    if (change === "actor") f.request.actor = {...f.request.actor, id: "user-2"};
    if (change === "session") f.request.sessionId = "session-2";
    if (change === "binding") {
      f.backend.analysisCatalog.mockResolvedValue({items: [{...descriptor, binding_ref: "signed:M1-new"}]});
      await f.call("metric_search", {keywords: ["新版余额"]});
      input.metric_refs = ["k3"];
    }
    const result = await f.call("metric_query", input);
    expect(result.isError, JSON.stringify(result.details)).not.toBe(true);
    expect(result.details).not.toHaveProperty("metadata_blockers");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it("本次授权解析失败仍停止访问，不能用旧阻塞绕过", async () => {
    const f = await blocked();
    f.resolveOrganizations.mockRejectedValue(new BackendApiError(403, "无权访问", "FORBIDDEN"));
    await expect(f.call("metric_query", {...f.input, method: "trend"})).rejects.toMatchObject({status: 403});
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
  });

  it("混合批新指标失败时保留原阻塞证据和未完成指标", async () => {
    const f = await blocked();
    f.backend.analysisExecute.mockRejectedValue(new BackendApiError(503, "服务异常", "UNAVAILABLE"));
    const result = await f.call("metric_query", {...f.input, metric_refs: ["k1", "k2"], method: "trend"});
    expect(result.details).toMatchObject({status: "partial", query_progress: {completed_metric_codes: ["M1"], pending_metric_codes: ["M2"]}});
    expect(JSON.parse(result.content[0].text)).toMatchObject({results: [{evidence_ref: "e1",
      metadata_blockers: [{metric_code: "M1", reason: "unknown_percentage_encoding"}]}, {status: "failed", error_code: "UNAVAILABLE"}]});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it("集合范围指纹改变后同机构编码也不能沿用旧阻塞", async () => {
    const f = await blocked();
    const cohort = {...f.input, scope: "all_banks", org_names: undefined};
    await f.call("metric_query", cohort);
    f.backend.resolveOrganizationScope.mockResolvedValue({status: "resolved", value: {codes: ["3200", "3201"],
      names: ["测试机构", "测试分行"], scope: {kind: "authorized_cohort", cohort: "rural_commercial_banks"}, scope_fingerprint: "changed-token"}});
    await f.call("metric_query", {...cohort, method: "trend"});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(3);
  });
});

describe("查询结果中的正式后续指标", () => {
  it.each(["navigation_parent_code", "comparison_parent_code"])(
    "同轮重读只投影仍有效的核查入口 %s", async (key) => {
      const f = fixture();
      const first = {...secondDescriptor, [key]: "M1"};
      const next = {...first, code: "M3", name: "另一项", binding_ref: "signed:M3"};
      f.backend.analysisExecute.mockResolvedValue(evidence({followup_metrics: [first, next]}));
      f.backend.analysisEvidence.mockResolvedValue(evidence({followup_metrics: [next]}));
      await f.call("metric_search", {keywords: ["余额"]});
      const initial = await f.call("metric_query", query);
      expect(JSON.parse(initial.content[0].text)).toMatchObject({followup_metrics: [
        {code: "M2", [key]: "M1"}, {code: "M3", [key]: "M1"},
      ]});
      const reread = await f.call("analysis_read", {run_ref: "analysis:one"});
      const projected: unknown = JSON.parse(reread.content[0].text);
      expect(projected).toMatchObject({reused: true, no_new_evidence: true, evidence_ref: "e1",
        followup_metrics: [{code: "M3", binding_ref: "k3", [key]: "M1"}]});
      expect(reread.content[0].text).not.toContain("signed:");
      const repeat = await f.call("metric_query", query);
      expect(repeat.details).toMatchObject({reused: true, no_new_evidence: true});
      expect(JSON.parse(repeat.content[0].text)).not.toHaveProperty("followup_metrics");
      expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    });

  it.each(["metric_query", "analysis_read"])(
    "%s 保留后续入口，下一次取数直接复用绑定",
    async (tool) => {
      const f = fixture();
      const followup = { ...secondDescriptor, name: "测试余额较同期", value_basis: "较同期" };
      const result = evidence({ followup_metrics: [followup] });
      const original = structuredClone(result);
      f.backend.analysisExecute.mockResolvedValue(result);
      f.backend.analysisEvidence.mockResolvedValue(result);
      await f.call("metric_search", { keywords: ["余额"] });
      let received: InquiryToolTestResult;
      if (tool === "analysis_read") {
        await f.bridge.setConversationId("conv-1");
        f.request.history = {
          ...f.request.history,
          analysisSource: () => Promise.resolve({ run_ref: "analysis:one", scope_id: "old-op" }),
        };
        received = await f.call(tool, { run_ref: "analysis:one" });
      } else {
        received = await f.call(tool, query);
      }
      expect(JSON.parse(received.content[0].text)).toMatchObject({
        followup_metrics: [
          { code: "M2", name: followup.name, binding_ref: "k2", value_basis: "较同期" },
        ],
      });
      expect(received.content[0].text).not.toContain("signed:");
      expect(result).toEqual(original);
      // 新请求对象从持久回执恢复绑定，覆盖刷新后的取数。
      const resumed = fixture(f.messages);
      await resumed.bridge.setConversationId("conv-1");
      const next = await resumed.call("metric_query", {
        ...query,
        metric_refs: ["k2"],
        date: "2026-07-31",
      });
      expect(next.isError, JSON.stringify(next.details)).not.toBe(true);
      expect(resumed.backend.analysisCatalog).not.toHaveBeenCalled();
      expect(resumed.backend.analysisExecute).toHaveBeenCalledTimes(1);
      expect(resumed.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        plan: { steps: [{ metric_refs: ["signed:M2"] }] },
      });
    },
  );
});

describe("从上轮比较事实下钻", () => {
  const periodFact = (period: "mom" | "yoy") => ({
    ref: "fact-" + period, run_ref: "history", metric_code: "total_" + period, metric_name: "总量" + period,
    base_name: "总量", base_code: "total", source_metric_code: "total", org_code: "3200", org_name: "甲行",
    date: "2026-08-27", period, direction: period === "mom" ? "decrease" as const : "increase" as const,
    binding_ref: "signed:total_" + period,
  });
  function setup() {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1};
    f.request.originalMessage = "哪块拉动的？";
    f.resolveDate.mockResolvedValue({status: "resolved", value: {start: "2026-08-27", end: "2026-08-27"}});
    f.backend.analysisCatalog.mockResolvedValue({items: [{code: "total", match_type: "exact", binding_ref: "signed:total"}],
      relations: [{kind: "classification", parent: "total", children: ["one", "two"]},
        {kind: "ratio", parent: "total", children: ["unrelated"]}]});
    const rows = ["mom", "yoy"].flatMap(period => ["total", "one", "two"].map(base => {
      const code = base + "_" + period;
      return {name: code, code, base_metric_code: base, comparison_period: period, binding_ref: "signed:" + code};
    }));
    f.request.backend.analysisBindMetrics = vi.fn().mockResolvedValue({items: rows, comparison_items: rows});
    return f;
  }
  it.each(["rate", "unconfirmed", "conflict", "hidden"])("已交付增幅作为追问起点，不替模型选取金额或下级 %s", async variant => {
    const f = setup();
    const rate = {
      code: "total_yoy_rate", name: "总量较同期增幅", binding_ref: "signed:total_yoy_rate",
      base_metric_code: "total", source_metric_code: "total", base_name: "总量",
      comparison_period: variant === "conflict" ? "mom" : "yoy", value_basis: "较同期增幅",
      unit: "%", ...(variant === "unconfirmed" ? {} : {value_encoding: "ratio"}),
    };
    const previous = periodFact("yoy");
    const source = evidence({
      run_ref: previous.run_ref, metric_descriptors: [rate],
      evidence_items: [{type: "fact", ref: "rate", metric_code: rate.code, value: "-0.015",
        org_code: previous.org_code, org_name: previous.org_name, date: previous.date}],
    });
    const answer = "上轮查询";
    const report = {kind: "business_report", status: "succeeded", public_answer: answer, run_refs: [previous.run_ref],
      report: {body_evidence: [{paragraph: 1, evidence_refs: ["rate"], ...(variant === "hidden" ? {displayed_refs: []} : {})}]}};
    const history: AgentMessage[] = [source, report].map((details, index) => ({
      role: "toolResult", toolName: index ? "analysis_answer" : "metric_query", toolCallId: String(index),
      content: [], details, isError: false, timestamp: index,
    }));
    const visible = comparisonHistory.preparePreviousAnswerReferences(f.request, history, answer, [source]);
    if (variant !== "rate") {
      expect(comparisonHistory.getPriorComparisonConclusions(f.request)).toEqual([]);
      return;
    }
    expect(visible).toMatchObject({comparison_conclusions: [
      {ref: "rate", comparison_role: "rate", period: "yoy", direction: "decrease"},
    ]});
    const changes = ["total", "one", "two"].map(base => ({
      name: base + "较同期", code: base + "_yoy", binding_ref: "signed:" + base + "_yoy",
      value_basis: "较同期", base_metric_code: base, comparison_period: "yoy",
    }));
    f.request.backend.analysisBindMetrics = vi.fn<BackendClient["analysisBindMetrics"]>().mockResolvedValue({
      items: [], comparison_items: changes, growth_rate_items: [rate],
    });
    f.backend.analysisExecute.mockImplementation(({plan}) => Promise.resolve(evidence({
      plan, execution_mode: "inquiry", metric_descriptors: [rate, ...changes],
      evidence_items: [rate, ...changes].filter(item => (plan as AnalysisPlan).steps.some(
        step => step.metric_refs.includes(item.binding_ref),
      )).map(m => ({
        ref: "new-" + m.code, type: "fact", metric_code: m.code, value: "-1",
        org_code: previous.org_code, org_name: previous.org_name, date: previous.date,
      })),
    })));
    const result = await f.call("metric_query", {
      purpose: "延续已见增幅调查", method: "observe", metric_refs: [],
      target_change: {mode: "new", attribution_request: true, attribution_refs: ["rate"]},
    });
    expect(result.isError, String(result.details.code)).not.toBe(true);
    const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    expect([...(plan.steps[0]?.metric_refs ?? [])].sort()).toEqual([
      "signed:total_yoy_rate",
    ]);
    const snapshot = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
    if (!snapshot) throw Error("未接纳调查");
    expect(inquiryTargetCoverage(f.messages, snapshot).required_observations?.map(item => item.metric_code))
      .toEqual([rate.code]);
    const sources = currentTurnEvidence(f.messages).filter(
      (item): item is typeof item & {evidence: InquiryEvidence} => item.evidence.kind === "analysis_evidence",
    );
    const {parentRefs} = attributionFacts(f.messages, sources, f.request.operationId);
    expect(parentRefs).toEqual([]);
  });
  it.each([
    {refs: [], extra: []},
    {refs: ["one_yoy"], extra: ["one_yoy"]},
    {refs: ["two_yoy", "one_yoy"], extra: ["two_yoy", "one_yoy"]},
  ])("同一归因目标按模型选择调查，不对分项增删口径 $refs", async ({refs, extra}) => {
    const f = setup();
    const prior = periodFact("yoy");
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([prior]);
    try {
      const result = await f.call("metric_query", {
        method: "observe", purpose: "核对变化线索", metric_refs: refs,
        target_change: {mode: "new", attribution_request: true, attribution_refs: [prior.ref]},
      });
      expect(result.isError, String(result.details.code)).not.toBe(true);
      const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
      expect(plan.steps.flatMap(s => s.metric_refs).sort()).toEqual(
        [prior.metric_code, ...extra].map(code => "signed:" + code).sort(),
      );
      expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.required_metrics)
        .toEqual([{metric_code: prior.metric_code}]);
    } finally { mock.mockRestore(); }
  });

  it("同一主题追问已交付的一个变化时，继承该变化的范围，不继承上轮其他取数办法", async () => {
    const f = setup();
    const prior = periodFact("mom");
    const baseline = {
      version: 1 as const, ref: "target:past", operationId: "past", sourceQuestion: "对比两种基期",
      topic: prior.base_name, organizations: {codes: [prior.org_code], names: [prior.org_name]},
      time: {date_selection: "exact" as const, start: prior.date, end: prior.date},
      required_metrics: [{metric_code: prior.base_code, comparisons: ["yoy" as const], comparison_basis: "period_values" as const}],
    };
    f.request.inquiryTargetContext = {version: 1, time_contract: 3, baseline};
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([prior]);
    try {
      const result = await f.call("metric_query", {
        method: "observe", purpose: "只解释上月变化", metric_refs: [],
        target_change: {mode: "update", base_ref: baseline.ref, attribution_request: true, attribution_refs: [prior.ref]},
      });
      expect(result.isError, String(result.details.code)).not.toBe(true);
      const snapshot = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
      if (!snapshot) throw Error("缺失调查目标");
      const required = inquiryTargetCoverage(f.messages, snapshot).required_observations;
      expect(required).toEqual([{metric_code: prior.metric_code, org_codes: [prior.org_code], dates: [prior.date]}]);
    } finally { mock.mockRestore(); }
  });
  it.each(["breakdown", "contribution"])("归因引用重建日期和机构不丢失本轮目标 %s", async goal => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions")
      .mockReturnValue([periodFact("yoy")]);
    try {
      const result = await f.call("metric_query", {
        purpose: "拆看上轮同比", method: "observe", metric_refs: [],
        target_change: {mode: "new", attribution_request: {goal}, attribution_refs: ["fact-yoy"],
          required_metrics: [{metric_code: "total_yoy"}, {metric_code: "total"}]},
      });
      expect(result.isError).not.toBe(true);
      expect(result.details.inquiry_target_snapshot).toMatchObject({
        required_metrics: [{metric_code: "total_yoy"}, {metric_code: "total"}],
      });
      expect(result.details.inquiry_attribution_goal).toBe(goal);
      expect(result.details.inquiry_attribution_anchors).toHaveLength(1);
    } finally { mock.mockRestore(); }
  });
  it.each([{periods:["yoy"]}, {periods:["mom", "yoy"]}])("按选中的结论绑定主项和显式选择的全部可比直接分项 %j", async ({periods}) => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions")
      .mockReturnValue([periodFact("mom"), periodFact("yoy")]);
    try {
      const result = await f.call("metric_query", {purpose: "解释变动", method: "observe",
        metric_refs: periods.flatMap(p => ["one_" + p,"two_" + p]),
        target_change: {mode:"new", attribution_request:true, attribution_refs:periods.map(p => "fact-" + p), chart_preference:"none"}});
      expect(result.details.inquiry_chart_preference).toBe("none");
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        drill_next: {tool: "metric_search", parents: ["one", "two"]},
      });
      expect(result.isError, JSON.stringify(result.details)).not.toBe(true);
      expect(result.details.inquiry_attribution_anchors).toEqual(periods.map(p =>
        ({metric_code:"total_" + p, org_code:"3200", date:"2026-08-27"})));
      const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
      expect(plan.steps.flatMap(s => s.metric_refs).sort()).toEqual(periods.flatMap(p =>
        ["one","total","two"].map(base => "signed:" + base + "_" + p)).sort());
      expect(result.details.inquiry_target_snapshot).toMatchObject({organizations:{codes:["3200"]},time:{start:"2026-08-27",end:"2026-08-27"}});
    } finally {mock.mockRestore();}
  });
  it.each([{source:"total", expected:["one","total","two"]}, {source:"foreign", expected:["total"]}])(
    "上轮只查差额时，凭其正式指标族及期间恢复直接分项 $source", async ({source, expected}) => {
      const f = setup();
      const fact: comparisonHistory.ComparisonConclusion = periodFact("mom");
      delete fact.base_code;
      const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([fact]);
      vi.mocked(f.request.backend.analysisBindMetrics).mockResolvedValueOnce({items:[{
        code:fact.metric_code, base_name:fact.base_name, source_metric_code:source, base_metric_code:"total",
        comparison_period:"mom", binding_ref:fact.binding_ref,
      }], comparison_items:[]});
      try {
        const result = await f.call("metric_query", {purpose:"解释变动", method:"observe",
          metric_refs:expected.map(base => base + "_mom"),
          target_change:{mode:"new", attribution_request:true, attribution_refs:[fact.ref]}});
        expect(result.isError, JSON.stringify(result.details)).not.toBe(true);
        expect(f.request.backend.analysisBindMetrics).toHaveBeenCalledWith([fact.metric_code],
          expect.objectContaining({includeComparisons:true}));
        const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
        expect(plan.steps.flatMap(step => step.metric_refs).sort()).toEqual(expected.map(base => "signed:" + base + "_mom"));
      } finally {mock.mockRestore();}
    },
  );
  it.each([
    {question:"上面增加的原因呢？", selection:"inherit", sameDirection:true, refs:["yoy"], expected:["mom", "yoy"]},
    {question:"只解释同比增加，只要文字。", selection:"selected", sameDirection:true, refs:["yoy"], expected:["yoy"]},
    {question:"请展开刚才说的第二项", selection:"selected", sameDirection:true, refs:["yoy"], expected:["yoy"]},
    {question:"上面增加的原因呢？", selection:undefined, sameDirection:true, refs:["mom", "yoy"], expected:["mom", "yoy"]},
    {question:"下降的原因呢？", selection:undefined, sameDirection:false, refs:["mom"], expected:["mom"]},
  ])("按本轮选定范围取同机构同日的主项和直接分项 $question", async ({
    question, selection, sameDirection, refs, expected,
  }) => {
    const f = setup();
    f.request.originalMessage = question;
    const mom = {...periodFact("mom"), direction: sameDirection ? "increase" as const : "decrease" as const};
    const yoy = periodFact("yoy");
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([
      mom, yoy,
      {...mom, ref:"different-org", org_code:"3201"},
      {...mom, ref:"different-day", date:"2026-07-31"},
      {...mom, ref:"different-metric", base_code:"loan", source_metric_code:"loan", base_name:"总贷款"},
    ]);
    try {
      const result = await f.call("metric_query", {purpose:"分项解释", method:"observe",
        metric_refs:expected.flatMap(p => ["one_"+p,"two_"+p]),
        target_change:{mode:"new", attribution_request:true, attribution_refs: refs.map(p => "fact-" + p),
          ...(selection ? {attribution_selection:selection} : {})}});
      expect(result.isError, JSON.stringify(result.details)).not.toBe(true);
      expect(result.details.inquiry_attribution_anchors).toEqual(expected.map(p => ({
        metric_code:"total_" + p, org_code:"3200", date:"2026-08-27",
      })));
      const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
      expect(plan.steps.flatMap(s => s.metric_refs).sort()).toEqual(expected.flatMap(period =>
        ["one","total","two"].map(base => "signed:" + base + "_" + period)).sort());
    } finally {mock.mockRestore();}
  });
  it("同向比较未选全且未定范围时，给出两种可执行范围，等模型明确后再查", async () => {
    const f = setup();
    f.request.originalMessage = "刚才说的总量，只解释同比增加的原因。";
    const mom = {...periodFact("mom"), direction:"increase" as const};
    const yoy = periodFact("yoy");
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([mom, yoy]);
    try {
      const input = {purpose:"分项解释", method:"observe", metric_refs:[], target_change:{
        mode:"new", attribution_request:true, attribution_refs:[yoy.ref]}};
      const retry = await f.call("metric_query", input);
      expect(retry.details).toMatchObject({code:"INQUIRY_ATTRIBUTION_SELECTION_REQUIRED", resolution:{
        selected:[{ref:yoy.ref, period:"yoy"}], inherit:[{ref:mom.ref, period:"mom"}, {ref:yoy.ref, period:"yoy"}],
      }});
      expect(JSON.stringify(retry.content)).not.toContain("signed:");
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      const result = await f.call("metric_query", {...input, target_change:{...input.target_change, attribution_selection:"selected"}});
      expect(result.isError, JSON.stringify(result.details)).not.toBe(true);
      expect(result.details.inquiry_attribution_anchors).toEqual([{metric_code:yoy.metric_code, org_code:yoy.org_code, date:yoy.date}]);
    } finally {mock.mockRestore();}
  });
  it("同一轮归因补查可读直接分项的基期余额，未核实的下级与其他比较期间仍拒绝", async () => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([periodFact("yoy")]);
    const supplemental = {purpose:"补查",method:"observe"};
    try {
      const result = await f.call("metric_query",{...supplemental, metric_refs:[],target_change:{
        mode:"new", attribution_request:true, attribution_refs:["fact-yoy"]}});
      expect(result.isError, JSON.stringify(result.details)).not.toBe(true);
      f.backend.analysisCatalog.mockResolvedValue({items:["one","grandchild_yoy","one_mom"].map(code => ({
        name:code, code, binding_ref:"signed:"+code,
      }))});
      await f.call("metric_search",{keywords:["分项"]});
      for (const code of ["grandchild_yoy","one_mom"]) {
        const wrong = await f.call("metric_query",{...supplemental,metric_refs:[code]});
        expect(wrong.details.code).toBe("INQUIRY_ATTRIBUTION_SCOPE");
        expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
      }
      f.resolveDate.mockResolvedValue({status:"resolved",value:{start:"2025-08-27",end:"2025-08-27"}});
      const base = await f.call("metric_query",{...supplemental,metric_refs:["one"],date:"2025-08-27"});
      expect(base.isError, JSON.stringify(base.details)).not.toBe(true);
      expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
        start:"2025-08-27",plan:{steps:[{method:"observe",metric_refs:["signed:one"]}]}});
      f.request.operationId = "next-op";
      f.request.originalMessage = "进一步查该分项";
      f.request.inquiryTargetContext = {version:1};
      const next = await f.call("metric_query",{...supplemental,metric_refs:["grandchild_yoy"],target_change:{
        mode:"new",topic:"分项",time:{expression:"2025-08-27"},organizations:{mode:"replace",scope:"named",names:["3200"]}}});
      expect(next.isError, JSON.stringify(next.details)).not.toBe(true);
    } finally {mock.mockRestore();}
  });
  it("同父多条关系合并直接分项，旧回执仍可补查同层但没有下钻凭据", async () => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions")
      .mockReturnValue([periodFact("yoy")]);
    try {
      f.backend.analysisCatalog.mockResolvedValueOnce({items: [], relations: [
        {kind: "classification", parent: "total", children: ["one"]},
        {kind: "composition", parent: "total", children: ["two", "one"]},
      ]});
      const supplemental = {purpose: "解释变动", method: "observe"};
      const first = await f.call("metric_query", {...supplemental, metric_refs: [],
        target_change: {mode: "new", attribution_request: true, attribution_refs: ["fact-yoy"]}});
      expect(first.details.inquiry_attribution_metric_scope).toMatchObject({
        bases: ["total", "one", "two"], differences: ["total_yoy", "one_yoy", "two_yoy"],
      });
      first.details.inquiry_attribution_metric_scope = {
        bases: ["total", "one", "two"], differences: ["total_yoy", "one_yoy", "two_yoy"],
      };
      f.backend.analysisCatalog.mockResolvedValue({items: ["two", "child_yoy"].map(code =>
        ({code, name: code, binding_ref: "signed:" + code})),
        relations: [{kind: "classification", parent: "two", children: ["child"]}],
      });
      await f.call("metric_search", {keywords: ["下级"]});
      const bind = vi.fn<BackendClient["analysisBindMetrics"]>();
      f.request.backend.analysisBindMetrics = bind;
      const branch = await f.call("metric_query", {...supplemental, metric_refs: ["child_yoy"]});
      expect(branch.details.code).toBe("INQUIRY_ATTRIBUTION_SCOPE");
      const same = await f.call("metric_query", {...supplemental, metric_refs: ["two"]});
      expect(same.isError).not.toBe(true);
      expect(bind).not.toHaveBeenCalled();
    } finally {mock.mockRestore();}
  });
  it.each([false,true])("先取得主项再明确选取直属差额后才能沿该分支继续，重复声明=%s", async repeat => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory,"getPriorComparisonConclusions").mockReturnValue([periodFact("mom")]);
    const ask = {purpose:"查分项",method:"observe"};
    const target_change = {mode:"new",attribution_request:true,attribution_refs:["fact-mom"]};
    const change = (base: string) => ({code:base+"_mom",name:base,base_metric_code:base,
      comparison_period:"mom",binding_ref:"signed:"+base+"_mom",unit:"元"});
    const receipt = (base: string, child: string) => evidence({run_ref:"analysis:"+base,
      metric_descriptors:[change(base)],evidence_items:[{...evidence().evidence_items[0],metric_code:base+"_mom"}],
      followup_metrics:[{...change(child),comparison_parent_code:base+"_mom"}]});
    try {
      f.backend.analysisExecute.mockResolvedValueOnce(receipt("total","one")).mockResolvedValueOnce(receipt("one","cost"));
      await f.call("metric_query",{...ask,target_change,metric_refs:[]});
      await f.call("metric_query",{...ask,...(repeat ? {target_change} : {}),metric_refs:["one_mom"]});
      f.request.backend.analysisBindMetrics = vi.fn<BackendClient["analysisBindMetrics"]>().mockResolvedValue({items:[change("cost")]});
      const next = await f.call("metric_query",{...ask,metric_refs:["cost_mom"]});
      expect(next.isError,JSON.stringify(next.details.code)).not.toBe(true);
      expect(f.backend.analysisExecute.mock.calls[2]?.[0]).toMatchObject({plan:{steps:[{metric_refs:["signed:cost_mom"]}]}});
    } finally {mock.mockRestore();}
  });

  it.each(["继承", "明示原机构", "另日", "其他机构", "撤权", "解析漂移"])(
    "仅唯一的已完成追因目标能给独立参考补齐同日范围，仍须复核授权 %s", async variant => {
      const f = setup();
      const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([periodFact("mom")]);
      const ask = {purpose: "核对背景", method: "observe"};
      const points = ["total","one"].map(base => ({
        code:base+"_mom", name:base, unit:"元", binding_ref:"signed:"+base+"_mom",
        base_metric_code:base, comparison_period:"mom", value_basis:"较上月",
      }));
      f.backend.analysisExecute.mockImplementationOnce(({plan}) => Promise.resolve(evidence({
        plan, run_ref:"analysis:main", execution_mode:"inquiry", metric_descriptors:points,
        evidence_items: points.map(m => ({...evidence().evidence_items[0], ref:m.code, metric_code:m.code})),
      })));
      try {
        const first = await f.call("metric_query", {...ask, metric_refs: ["one_mom"],
          target_change: {mode: "new", attribution_request: true, attribution_refs: ["fact-mom"]}});
        expect(first.isError).not.toBe(true);
        f.backend.analysisCatalog.mockResolvedValue({items: [descriptor]});
        await f.call("metric_search", {keywords: ["其他口径"]});
        if (variant === "撤权") f.resolveOrganizations.mockResolvedValueOnce({status: "not_found"});
        if (variant === "解析漂移") f.resolveOrganizations.mockResolvedValueOnce({
          status:"resolved", value: {codes:["3201"], names:["测试分行"]},
        });
        const other = variant === "其他机构";
        const explicit = other || variant === "另日";
        const day = explicit ? "2026-01-13" : "2026-08-27";
        if (explicit) f.resolveDate.mockResolvedValue({status:"resolved", value:{start:day, end:day}});
        const res = await f.call("metric_query", {...ask, independent: true, metric_refs: [descriptor.code],
          ...(other || variant === "明示原机构" ? {scope: "named", org_names: [other ? "测试分行" : "3200"]} : {}),
          ...(explicit ? {date: day} : {}),
        });
        if (variant === "撤权" || variant === "解析漂移") {
          expect(res.details.code).toBe(variant === "撤权" ? "ANALYSIS_SCOPE_UNRESOLVED" : "INQUIRY_TARGET_SCOPE_CHANGED");
          expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
          return;
        }
        expect(res.isError, JSON.stringify(res.details.code)).not.toBe(true);
        expect(res.details.inquiry_scope_role).toBe("reference");
        expect(res.details.inquiry_target_snapshot).toBeUndefined();
        expect(f.backend.analysisExecute.mock.calls[1]?.[0]).toMatchObject({
          org_codes: [other ? "3201" : "3200"], start: day, end: day,
        });
      } finally {mock.mockRestore();}
    },
  );

  it.each(["原因", "两主项", "两主项倒序", "只查主项", "缺一期分项", "空值", "其他机构", "参考项", "过期", "指定贡献", "另有必答项", "进入纠错"])(
    "追因根据实际等待为首答留时间，不替代必需取证 %s", async variant => {
      const f = setup();
      const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions")
        .mockReturnValue([periodFact("mom"), periodFact("yoy")]);
      try {
        const points = ["total","one"].flatMap(base => ["mom","yoy"].map(period => ({
          code:base+"_"+period, name:base, unit:"元", binding_ref:"signed:"+base+"_"+period,
          base_metric_code:base, comparison_period:period, value_basis:period === "mom" ? "较上月" : "较同期",
        })));
        f.backend.analysisExecute.mockImplementationOnce(({plan}) => Promise.resolve(evidence({
          plan, run_ref:"analysis:main", execution_mode:"inquiry", metric_descriptors:points, complete:true,
          evidence_items: points.filter(p => p.base_metric_code === "total" || variant !== "只查主项" &&
            !(variant === "缺一期分项" && p.comparison_period === "mom")).map(p => ({
              ...evidence().evidence_items[0], ref:p.code, metric_code:p.code,
              ...(p.code === "one_yoy" && variant === "空值" ? {value:null} : {}),
              ...(p.code === "one_yoy" && variant === "其他机构" ? {org_code:"elsewhere"} : {}),
            })),
        })));
        const first = await f.call("metric_query", {purpose:"分辨两期变化",method:"observe",
          metric_refs: variant === "只查主项" ? [] : ["one_mom","one_yoy"],
          target_change: {mode:"new", attribution_request:true, attribution_refs:["fact-mom","fact-yoy"]}});
        expect(first.isError, JSON.stringify(first.details.code)).not.toBe(true);
        const snapshot = readInquiryTargetSnapshot(first.details.inquiry_target_snapshot);
        if (!snapshot) throw Error("无受理目标");
        if (variant === "两主项" || variant === "两主项倒序") {
          // 两个独立主项使用相同基期。共享候选池中只有第一个主项的下级已查询。
          const two = points.filter(point => point.code !== "one_yoy").map(point =>
            point.code === "total_yoy" ? {...point,base_metric_code:"another",comparison_period:"mom",value_basis:"较上月"} : point);
          first.details.metric_descriptors = variant === "两主项" ? two : two.reverse();
          first.details.evidence_items = two.map(point =>
            ({...evidence().evidence_items[0],ref:point.code,metric_code:point.code}));
          const anchors = first.details.inquiry_attribution_anchors;
          if (!Array.isArray(anchors)) throw Error("没有主项");
          const samePeriod = anchors.map((anchor:unknown) => {
            if (!anchor || typeof anchor !== "object") throw new Error("主项缺少坐标");
            return {...anchor,period:"mom"};
          });
          first.details.inquiry_attribution_anchors = variant === "两主项" ? samePeriod : samePeriod.reverse();
        }
        if (variant === "指定贡献") first.details.inquiry_attribution_goal = "contribution";
        if (variant === "参考项") first.details.inquiry_scope_role = "reference";
        if (variant === "过期") first.details.execution_turn_id = "another-turn";
        if (variant === "另有必答项") first.details.inquiry_target_snapshot = {
          ...snapshot, required_metrics: [...(snapshot.required_metrics ?? []), {metric_code:"M3"}],
        };
        if (variant === "进入纠错") f.messages.push({
          role:"toolResult",toolName:"analysis_answer",toolCallId:"answer",content:[],timestamp:2,
          isError:true,details:{status:"error",code:"INQUIRY_TARGET_INCOMPLETE"},
        });
        const tools = [{name:"metric_query"}, {name:"analysis_answer"}];
        const available = (ms: number) => observeRoundExecution(new RoundExecution({
          request_id:"test", operation_id:f.request.operationId,
        }, 0, undefined, () => ms), () => inquiryPayload({tools}, f.messages, true, "native", f.request).tools);
        if (variant === "原因") {
          // 第一批事实已就绪，允许先答、继续调查或只挑额外数据，不必再编排成一篇长稿。
          const answer = createInquiryReportTool();
          const shown = inquiryPayload({tools:[{name:answer.name, parameters:answer.parameters}]},
            f.messages, true, "native", f.request);
          expect(shown.tools).toHaveProperty("0.parameters.properties.comparisons.items.properties.input_refs");
          expect(shown.tools).toHaveProperty("0.parameters.properties.investigation.items.properties.question");
          expect(shown.tools).toHaveProperty("0.parameters.properties.document_kind");
          expect(shown.tools).toHaveProperty("0.parameters.properties.diagnosis.type",
            answer.parameters.properties.diagnosis.type);
          expect(shown.tools).not.toHaveProperty("0.parameters.properties.interpretations");
          expect(answer.parameters.properties.diagnosis.type).toBe("string");
        }
        expect(available(2000)).toContainEqual(tools[0]);
        if (variant === "原因") expect(available(21000)).toEqual([tools[1]]);
        else expect(available(21000)).toContainEqual(tools[0]);
      } finally {mock.mockRestore();}
    },
  );

  it("目录可达且取到父值后可沿签发分支继续，回边、未选同级与跨期不能开放其他分支", () => {
    const scope = {bases:["selected", "sibling"], branches: [{base:"selected", period:"mom"}]};
    const links = [
      {parent:"selected", children:["group"]},
      {parent:"group", children:["middle"]},
      {parent:"middle", children:["no_proof"]},
      {parent:"middle", period:"mom", children:["child", "sibling"]},
      {parent:"child", period:"mom", children:["group", "leaf"]},
      {parent:"sibling", period:"mom", children:["cousin"]},
      {parent:"leaf", period:"yoy", children:["other_period"]},
    ];
    const descriptors = ["middle","child","leaf","sibling","cousin","other_period","no_proof"].map(base => ({
      code:base+"_mom", base_metric_code:base, comparison_period:"mom",
    }));
    for (const order of [links, [...links].reverse()]) {
      expect(expandableDrillParents(scope, order, descriptors)).toEqual(new Set(["middle_mom","child_mom","leaf_mom"]));
    }
  });

  it("同期间逐级按已查父项取证，不因层数丢失真实分支，也不能凭另一期间的值进入下级", async () => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions")
      .mockReturnValue([periodFact("mom"), periodFact("yoy")]);
    const args = {purpose: "逐项核对两种变化", method: "observe",
      target_change: {mode: "new", attribution_request: true, attribution_refs: ["fact-mom", "fact-yoy"]}};
    const changes = (base: string) => ["mom", "yoy"].map(period => {
      const code = base + "_" + period;
      return {code, name: code, base_metric_code: base, comparison_period: period,
        binding_ref: "signed:" + code, unit: "元"};
    });
    const receipt = (parent: string, child: string) => evidence({
      run_ref: "analysis:" + parent, metric_descriptors: changes(parent),
      evidence_items: changes(parent).map(item => ({...evidence().evidence_items[0],
        metric_code: item.code, ref: item.code})),
      followup_metrics: changes(child).map(item => ({
        ...item, comparison_parent_code: parent + "_" + item.comparison_period,
      })),
    });
    try {
      f.backend.analysisExecute.mockResolvedValueOnce(receipt("one", "cost"));
      const first = await f.call("metric_query", {...args, metric_refs: ["one_mom","one_yoy"]});
      const view = JSON.parse(first.content[0].text) as {followup_metrics: {binding_ref: string}[]};
      expect(view.followup_metrics).toHaveLength(2);
      const refs = view.followup_metrics.map(row => row.binding_ref);
      const bind = vi.fn<BackendClient["analysisBindMetrics"]>(codes => Promise.resolve({
        items: ["cost", "rent", "lease"].flatMap(changes).filter(item => codes.includes(item.code)),
      }));
      f.request.backend.analysisBindMetrics = bind;
      f.backend.analysisExecute.mockResolvedValueOnce(receipt("cost", "rent"));
      const result = await f.call("metric_query", {...args, metric_refs: refs});
      expect(result.isError, JSON.stringify(result.details)).not.toBe(true);
      expect(f.backend.analysisExecute.mock.calls[1]?.[0]).toMatchObject({
        plan: {steps: [{metric_refs: ["signed:cost_mom", "signed:cost_yoy"]}]},
      });
      expect(first.content[0].text).not.toContain("metric_search");
      const rent = receipt("rent", "lease");
      rent.evidence_items = rent.evidence_items.filter(item => item.metric_code !== "rent_yoy");
      f.backend.analysisExecute.mockResolvedValueOnce(rent);
      const next = await f.call("metric_query", {...args, metric_refs: ["rent_mom", "rent_yoy"]});
      expect(next.isError).not.toBe(true);
      expect(next.details.followup_metrics).toHaveLength(2);
      expect(JSON.parse(next.content[0].text)).toMatchObject({followup_metrics:[{code:"lease_mom"}]});
      f.backend.analysisEvidence.mockResolvedValueOnce(rent);
      const reread = await f.call("analysis_read", {run_ref: "analysis:rent"});
      expect(reread.isError).not.toBe(true);
      expect(JSON.parse(reread.content[0].text)).toMatchObject({followup_metrics:[{code:"lease_mom"}]});
      const crossPeriod = await f.call("metric_query", {...args, metric_refs: ["lease_yoy"]});
      expect(crossPeriod.details.code).toBe("INQUIRY_ATTRIBUTION_SCOPE");
      f.backend.analysisExecute.mockResolvedValueOnce(receipt("lease", "cost"));
      const continued = await f.call("metric_query", {...args, metric_refs: ["lease_mom"]});
      expect(continued.isError).not.toBe(true);
      expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(1);
      expect(f.backend.analysisExecute).toHaveBeenCalledTimes(4);
    } finally {mock.mockRestore();}
  });
  it("同轮补查保留已选择的直属差额，未核实的额外项不能借同批执行", async () => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([periodFact("mom")]);
    try {
      await f.call("metric_query",{purpose:"查变化", method:"observe",metric_refs:["one_mom"],
        target_change:{mode:"new",attribution_request:true,attribution_refs:["fact-mom"]}});
      const next = await f.call("metric_query",{purpose:"继续",method:"observe",metric_refs:["two_mom","absent"]});
      expect(next.details).toMatchObject({status:"partial",complete:false,unresolved_metrics:[{term:"absent"}]});
      expect(f.backend.analysisExecute.mock.calls[1]?.[0]).toMatchObject({plan:{steps:[{metric_refs:["signed:two_mom"]}]}});
      expect(inquiryBatchGaps(f.messages,f.request.operationId)).toHaveLength(1);
    } finally {mock.mockRestore();}
  });
  it("实际调查的直接与间接分项不会升级为用户必答指标", async () => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions")
      .mockReturnValue([periodFact("yoy")]);
    try {
      const items = ["total", "one", "two"].map(base => ({
        name: base, code: base + "_yoy", binding_ref: "signed:" + base + "_yoy",
        base_metric_code: base, comparison_period: "yoy", value_basis: "较同期",
      }));
      f.backend.analysisExecute.mockResolvedValueOnce(evidence({
        metric_descriptors: items,
        evidence_items: items.map(m => ({...evidence().evidence_items[0], ref: m.code, metric_code: m.code})),
      }));
      const first = await f.call("metric_query", {purpose:"追查同期变动", method:"observe", metric_refs:[],
        target_change:{mode:"new", attribution_request:true, attribution_refs:["fact-yoy"]}});
      const target = readInquiryTargetSnapshot(first.details.inquiry_target_snapshot);
      if (!target) throw new Error("缺少受理目标");
      const scope = inquiryTargetCoverage(f.messages, target);
      expect(scope.required_observations?.map(m => m.metric_code)).toEqual(["total_yoy"]);
      expect(scope.complete).toBe(true);
    } finally { mock.mockRestore(); }
  });
  it.each(["period", "parent", "actor", "date", "operation", "signature", "rate"])(
    "回执中的分项不能脱离当前父项和已核实的范围 %s", async variant => {
      const f = setup();
      const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions")
        .mockReturnValue([periodFact("mom"), periodFact("yoy")]);
      const args = {purpose: "核对同口径的分项", method: "observe",
        target_change: {mode: "new", attribution_request: true, attribution_refs: ["fact-mom", "fact-yoy"]}};
      const parent = {name:"中间项", code:"one_mom", base_metric_code:"one", comparison_period:"mom",
        unit:"元", binding_ref:"signed:one_mom"};
      const child = {name:"下级", code:"next", base_metric_code:"child", comparison_period:"mom",
        comparison_parent_code: variant === "parent" ? "two_mom" : "one_mom", binding_ref:"signed:next"};
      try {
        f.backend.analysisExecute.mockResolvedValueOnce(evidence({
          metric_descriptors: [parent], followup_metrics: [child],
          evidence_items: [{...evidence().evidence_items[0], metric_code: parent.code,
            org_code: variant === "actor" ? "3201" : "3200", date: variant === "date" ? "2025-08-27" : "2026-08-27"}],
        }));
        const first = await f.call("metric_query", {...args, metric_refs: []});
        expect(first.isError).not.toBe(true);
        if (variant === "operation") first.details.execution_turn_id = "different";
        f.request.backend.analysisBindMetrics = vi.fn().mockResolvedValue({items:[{
          ...child, comparison_period:variant === "period" ? "yoy" : "mom",
          ...(variant === "rate" ? {value_basis:"较上月增幅", unit:"%", value_encoding:"ratio"} : {}),
          binding_ref:variant === "signature" ? "replaced" : child.binding_ref,
        }]});
        const denied = await f.call("metric_query", {...args, metric_refs:["next"]});
        expect(denied.details.code).toBe("INQUIRY_ATTRIBUTION_SCOPE");
        expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
      } finally {mock.mockRestore();}
    },
  );
  it("已选直接分项沿本轮目录下钻，合批复核差额的指标族和期间，不扩展到其他口径", async () => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions")
      .mockReturnValue([periodFact("yoy")]);
    const supplemental = {purpose: "拆解已选期间", method: "observe"};
    try {
      const first = await f.call("metric_query", {...supplemental, metric_refs: ["one_yoy"],
        target_change: {mode: "new", attribution_request: true, attribution_refs: ["fact-yoy"]}});
      expect(first.isError).not.toBe(true);
      const codes = ["subtotal_yoy", "left_yoy", "right_yoy", "left_mom", "left_rate", "deep_yoy", "ratio_yoy", "unknown_yoy"];
      const items = codes.map(code => ({name: code, code, binding_ref: "signed:" + code}));
      f.backend.analysisCatalog.mockResolvedValue({
        items, relations: [
          {kind: "classification", parent: "one", children: ["subtotal"]},
          {kind: "composition", parent: "subtotal", children: ["left", "right"]},
          {kind: "classification", parent: "left", children: ["deep", "one"]},
          {kind: "ratio", parent: "one", children: ["ratio"]},
        ],
      });
      const search = await f.call("metric_search", {keywords: ["下级"]});
      const bind = vi.fn<BackendClient["analysisBindMetrics"]>(requested => Promise.resolve({
        items: items.filter(item => requested.includes(item.code)).map(item => {
          const [base, period] = item.code.split("_");
          return period === "rate" ? item : {...item, base_metric_code: base, comparison_period: period};
        }),
      }));
      f.request.backend.analysisBindMetrics = bind;
      const wanted = codes.slice(0, 3);
      const valid = await f.call("metric_query", {...supplemental, metric_refs: wanted});
      expect(valid.isError, JSON.stringify(valid.details)).not.toBe(true);
      expect(bind).toHaveBeenCalledTimes(1);
      expect(bind).toHaveBeenCalledWith(wanted, expect.objectContaining({includeComparisons: true}));
      expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
        start: "2026-08-27", plan: {steps: [{method: "observe", metric_refs: wanted.map(code => "signed:" + code).sort()}]},
      });
      for (const code of codes.slice(3)) {
        const res = await f.call("metric_query", {...supplemental, metric_refs: ["left_yoy", code]});
        expect(res.details.code, code).toBe("INQUIRY_ATTRIBUTION_SCOPE");
      }
      f.resolveDate.mockResolvedValue({status: "resolved", value: {start: "2025-08-27", end: "2025-08-27"}});
      const otherDay = await f.call("metric_query", {...supplemental, metric_refs: wanted, date: "2025-08-27"});
      expect(otherDay.details.code).toBe("INQUIRY_ATTRIBUTION_SCOPE");
      f.resolveDate.mockResolvedValue({status: "resolved", value: {start: "2026-08-27", end: "2026-08-27"}});
      const otherOrg = await f.call("metric_query", {...supplemental, metric_refs: wanted,
        scope: "named", org_names: ["测试分行"]});
      expect(otherOrg.details.code).toBe("INQUIRY_TARGET_SCOPE_CHANGED");
      search.details.execution_turn_id = "earlier";
      const stale = await f.call("metric_query", {...supplemental, metric_refs: wanted});
      expect(stale.details.code).toBe("INQUIRY_ATTRIBUTION_SCOPE");
      expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
    } finally {mock.mockRestore();}
  });
  it("重复声明相同的双期间结论仍可继续下钻，不把补查当作首次查直接分项", async () => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions")
      .mockReturnValue([periodFact("mom"), periodFact("yoy")]);
    try {
      const args = {purpose: "解释两期变化", method: "observe", scope: "named", org_names: ["3200"],
        target_change: {mode: "new", time: {expression: "2026-08-27"},
          organizations: {mode: "replace", scope: "named", names: ["3200"]},
          attribution_request: true, attribution_refs: ["fact-mom", "fact-yoy"]}};
      const first = await f.call("metric_query", {...args, metric_refs: ["one_mom","one_yoy"]});
      expect(first.isError, JSON.stringify(first.details)).not.toBe(true);
      const items = ["mom", "yoy"].flatMap(period => ["subtotal", "left", "right", "subtotal2"].map(base => {
        const code = base + "_" + period;
        return {name: code, code, base_metric_code: base, comparison_period: period, binding_ref: "signed:" + code,
          source_metric_code: base, value_basis: period === "mom" ? "较上月" : "较同期"};
      }));
      f.backend.analysisCatalog.mockResolvedValue({items, relations: [
        {kind: "classification", parent: "one", children: ["subtotal", "subtotal2"]},
        {kind: "classification", parent: "subtotal", children: ["left", "right"]},
      ]});
      await f.call("metric_search", {keywords: ["下级"]});
      const metric_refs = items.filter(item => item.base_metric_code !== "right").map(item => item.code);
      const query = {...args, metric_refs, target_change: {...args.target_change, attribution_refs: ["fact-yoy", "fact-mom"]}};
      const bind = vi.fn<BackendClient["analysisBindMetrics"]>(requested => Promise.resolve({
        items: items.filter(item => requested.includes(item.code)),
      }));
      f.request.backend.analysisBindMetrics = bind;
      const next = await f.call("metric_query", query);
      expect(next.isError, JSON.stringify(next.details)).not.toBe(true);
      expect(JSON.parse(next.content[0].text)).toMatchObject({
        drill_followup: {candidates: [{code: "right_mom"}, {code: "right_yoy"}]},
      });
      expect(bind).toHaveBeenCalledTimes(1);
      expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
        plan: {steps: [{method: "observe", metric_refs: metric_refs.map(code => "signed:" + code).sort()}]},
      });
      await f.call("metric_query", {...query, relation_id: "unneeded"});
      const changed = await f.call("metric_query", {...query, target_change: {...args.target_change, attribution_refs: ["fact-mom"]}});
      expect(changed.isError).toBe(true);
      expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
    } finally {mock.mockRestore();}
  });
  it("下钻候选按已选期间成组提供短引用，混入目录外分项或未绑定编码时拒绝整批并给出重试引用", async () => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions")
      .mockReturnValue([periodFact("mom"), periodFact("yoy")]);
    try {
      const args = {purpose: "核实两个期间", method: "observe", target_change:
        {mode: "new", attribution_request: true, attribution_refs: ["fact-mom", "fact-yoy"]}};
      await f.call("metric_query", {...args, metric_refs: ["one_mom","one_yoy"]});
      const bases = ["subtotal", "left", "right"];
      const items = [...bases, "other"].flatMap(base => ["mom", "yoy", "ytd"].map(period => {
        const code = base + "_" + period;
        return {name: code, code, base_metric_code: base, comparison_period: period, binding_ref: "signed:" + code};
      }));
      f.backend.analysisCatalog.mockResolvedValue({items: items.filter(item => item.code !== "subtotal_mom"), relations: [
        {kind: "classification", parent: "one", children: ["subtotal"]},
        {kind: "classification", parent: "subtotal", children: ["left", "right"]},
      ]});
      const bind = vi.fn<BackendClient["analysisBindMetrics"]>(requested => Promise.resolve({
        items: items.filter(item => requested.includes(item.code)), comparison_items: items,
      }));
      f.request.backend.analysisBindMetrics = bind;
      const search = await f.call("metric_search", {keywords: ["下级"]});
      expect(bind).toHaveBeenCalledWith(bases, expect.objectContaining({includeComparisons: true}));
      const view = JSON.parse(search.content[0].text) as {drill_query: {metric_refs: string[]}};
      const refs = view.drill_query.metric_refs;
      expect(refs).toHaveLength(6);
      expect(refs.every(ref => /^k\d+$/.test(ref))).toBe(true);
      expect(search.content[0].text).not.toContain("signed:");
      for (const bad of ["not_bound", "other_yoy"]) {
        const result = await f.call("metric_query", {...args, metric_refs: ["left_yoy", bad]});
        expect(result.isError).toBe(true);
        expect(result.details.resolution).toMatchObject({metric_refs: refs});
      }
      expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
      const corrected = await f.call("metric_query", {...args, metric_refs: refs});
      expect(corrected.isError, JSON.stringify(corrected.details)).not.toBe(true);
      // 两期全部选完，无须再提示重复补查。实际分项与期间在下方逐一核对。
      expect(JSON.parse(corrected.content[0].text)).not.toHaveProperty("drill_followup");
      expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
        plan: {steps: [{method: "observe", metric_refs: bases.flatMap(base =>
          ["signed:" + base + "_mom", "signed:" + base + "_yoy"]).sort()}]},
      });
    } finally {mock.mockRestore();}
  });
  it("普通取值的空归因列表不选择历史，非空引用仍要求明确的归因目标", async () => {
    const f = setup();
    await f.call("metric_search", {keywords:["余额"]});
    const args = {purpose:"读取",method:"observe",metric_refs:["k1"]};
    const change = {mode:"new",topic:"余额",time:{expression:"最新"},
      organizations:{mode:"replace",scope:"named",names:["3200"]}};
    const forbidden = await f.call("metric_query",{...args,target_change:{...change,attribution_refs:["prior"]}});
    expect(forbidden.details.code).toBe("INQUIRY_ATTRIBUTION_SCOPE");
    const ordinary = await f.call("metric_query",{...args,target_change:{...change,attribution_refs:[]}});
    expect(ordinary.details).toMatchObject({status:"succeeded"});
    expect(ordinary.details).not.toHaveProperty("inquiry_attribution_anchors");
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
  });

  it.each(["first","second","third","first-hidden","no-source","duplicate","expand","two-plans","lost"])(
    "用户按调查顺序选择时，不能按正文比较顺序重排或把其他期间带入 %s", async variant => {
      const f = setup();
      const ordered = [periodFact("yoy"),periodFact("mom")];
      const source = evidence({run_ref:"history",
        metric_descriptors:ordered.map(item=>({...item,code:item.metric_code,name:item.metric_name,
          base_metric_code:item.base_code,value_basis:item.period === "mom" ? "较上月" : "较同期"})),
        evidence_items:ordered.map(item=>({type:"fact",ref:item.ref,metric_code:item.metric_code,value:"-10",
          org_code:item.org_code,org_name:item.org_name,date:item.date})),
      });
      const report = {kind:"business_report",status:"succeeded",public_answer:"已展示",run_refs:["history"],
        report:{body_evidence:[{paragraph:1,evidence_refs:["fact-yoy","fact-mom"]}],
          investigations:["fact-mom",variant==="two-plans"||variant==="lost"?"fact-mom":"fact-yoy"].map((ref,index)=>({status:"unverified",purpose:"follow_up",
            scope:"测试",question:index?"是否与期限有关？":"如何区分两种解释？",approach:"按来源分别核对。",evidence_refs:[ref]}))}};
      const history:AgentMessage[]=[source,report].map((details,index)=>({
        role:"toolResult",toolName:index?"analysis_answer":"metric_query",toolCallId:String(index),content:[],
        details,isError:false,timestamp:index,
      }));
      if (variant === "first-hidden") Object.assign(source,{evidence_items:source.evidence_items.slice(0,1)});
      const view = comparisonHistory.preparePreviousAnswerReferences(f.request,history,"已展示",variant==="no-source"?[]:[source]);
      if (variant === "first" || variant === "second") {
        expect(view).toMatchObject({unverified_investigations:{items:[
          {position:1,ref:"investigation.1",anchor_ref:"fact-mom"},{position:2,ref:"investigation.2",anchor_ref:"fact-yoy"},
        ]}});
      }
      const refs = variant==="duplicate" ? ["investigation.1","fact-mom"] :
        variant==="two-plans" ? ["investigation.1","investigation.2"] :
        variant==="lost" ? ["investigation.1","investigation.7"] :
        [variant==="second" ? "investigation.2":variant==="third"?"investigation.3":"investigation.1"];
      const result = await f.call("metric_query",{purpose:"核实所选项",method:"observe",metric_refs:[],
        target_change:{mode:"new",attribution_request:true,attribution_refs:refs,
          ...(variant==="expand"?{attribution_selection:"inherit"}:{})}});
      if (variant === "first" || variant === "second" || variant==="two-plans") {
        expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[
          {metric_refs:[variant==="second" ? "signed:total_yoy":"signed:total_mom"]},
        ]}});
      } else {
        expect(result.isError).toBe(true);
        expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      }
    });

  it("已展示变化只携带同批同基期的导航，重试从本轮目录选择，不能沿用旧签名", async () => {
    const f = setup();
    const prior = periodFact("mom");
    const parent = {...prior, code: prior.metric_code, name: prior.metric_name,
      base_metric_code: prior.base_code, value_basis:"较上月"};
    const source = evidence({
      run_ref: prior.run_ref, metric_descriptors:[parent],
      followup_metrics: ["mom", "yoy"].map(period => ({
        name:"一项" + period, code:"one_" + period, comparison_period:period,
        binding_ref:"signed:old_" + period, comparison_parent_code:prior.metric_code, base_metric_code:"one",
      })),
      evidence_items:[{type:"fact",ref:prior.ref,metric_code:prior.metric_code,value:"-10",
        org_code:prior.org_code,org_name:prior.org_name,date:prior.date}],
    });
    const report = {kind:"business_report",status:"succeeded",public_answer:"已展示",run_refs:[prior.run_ref],
      report:{body_evidence:[{paragraph:1,evidence_refs:[prior.ref]}],
        investigations:[{status:"unverified",purpose:"follow_up",scope:"测试",question:"值得核查吗？",
          approach:"按来源对照。",evidence_refs:[prior.ref]}]}};
    const history:AgentMessage[]=[source,report].map((details,index)=>({
      role:"toolResult",toolName:index?"analysis_answer":"metric_query",toolCallId:String(index),content:[],
      details,isError:false,timestamp:index,
    }));
    const view = comparisonHistory.preparePreviousAnswerReferences(f.request,history,"已展示",[source]);
    expect(view).toMatchObject({comparison_conclusions:[{followup_metrics:[{code:"one_mom",name:"一项mom"}]}]});
    expect(view).toMatchObject({unverified_investigations:{items:[{position:1,anchor_ref:prior.ref}]}});
    expect(JSON.stringify(view)).not.toMatch(/signed:|one_yoy/);
    const args = {purpose:"核对", method:"observe", target_change:{mode:"new", attribution_request:true,
      attribution_refs:[prior.ref]}};
    const bad = await f.call("metric_query", {...args,metric_refs:["no_such_code"]});
    expect(bad.details).toMatchObject({code:"ANALYSIS_BINDING_INVALID"});
    expect(bad.details.resolution).toHaveProperty("candidates",expect.arrayContaining([{name:"two_mom",code:"two_mom"}]));
    expect(bad.content[0].text).not.toMatch(/signed:|one_yoy/);
    expect(bad.content[0].text).toContain("independent");
    expect(bad.content[0].text).toContain("metric_search");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const queried = ["total_mom","one_mom"];
    f.backend.analysisExecute.mockImplementation(({plan}) => Promise.resolve(evidence({
      plan, execution_mode:"inquiry", complete:true,
      metric_descriptors:queried.map(code => ({name:code,code,binding_ref:"signed:" + code})),
      evidence_items:queried.map(code => ({type:"fact",ref:"current-" + code,metric_code:code,
        date:prior.date,org_code:prior.org_code,org_name:prior.org_name,value:"-10",unit:"元"})),
    })));
    const retry = await f.call("metric_query", {...args,metric_refs:["one_mom","no_such_code"]});
    expect(retry.isError).not.toBe(true);
    expect(retry.details).toMatchObject({status:"partial", complete:false,
      unresolved_metrics:[{term:"no_such_code",candidates:[]}], query_progress:{pending_metric_codes:[]}});
    expect(retry.content[0].text).not.toContain("signed:old");
    expect((f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan).steps[0]?.metric_refs)
      .toEqual(["signed:one_mom","signed:total_mom"]);
    expect(comparisonHistory.preparePreviousAnswerReferences(f.request,history,"已展示",[]))
      .not.toHaveProperty("comparison_conclusions");
  });
  it("分项引用未经绑定时可用已选结论重试，不擅自扩大分项范围", async () => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([periodFact("mom")]);
    try {
      const args = {purpose:"解释变动", method:"observe", target_change:{mode:"new", attribution_request:true,
        attribution_refs:["fact-mom"]}};
      const invalid = await f.call("metric_query", {...args, metric_refs:["UNKNOWN"]});
      expect(invalid.details).toMatchObject({code:"ANALYSIS_BINDING_INVALID"});
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      const corrected = await f.call("metric_query", {...args, metric_refs:[]});
      expect(corrected.isError, JSON.stringify(corrected.details)).not.toBe(true);
    } finally {mock.mockRestore();}
  });
  it("明确独立的新问题可以查新机构；历史来源不扩大机构权限", async () => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([periodFact("yoy")]);
    try {
      const command = {purpose:"解释另一机构的变动", method:"observe", target_change:{mode:"new", topic:"余额",
        time:{expression:"2026-08-27"}, organizations:{mode:"replace",scope:"named",names:["异地行"]}, attribution_request:true}};
      const invalid = await f.call("metric_query", {...command,metric_refs:[],
        target_change:{...command.target_change, attribution_refs:["fact-yoy"]}});
      expect(invalid.details).toMatchObject({code:"INQUIRY_ATTRIBUTION_SCOPE"});
      expect(invalid.details).not.toHaveProperty("inquiry_target_snapshot");
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      f.backend.analysisCatalog.mockResolvedValue({items:[descriptor]});
      await f.call("metric_search",{keywords:["余额"]});
      const other = await f.call("metric_query",{...command,metric_refs:["k1"],
        target_change:{...command.target_change, attribution_refs:[]}});
      expect(other.isError, JSON.stringify(other.details)).not.toBe(true);
      expect(other.details).not.toHaveProperty("inquiry_attribution_anchors");
    } finally {mock.mockRestore();}
  });
  it.each(["sample", "direction", "separate"])("只展示样本的差额不能变成上轮已答方向 %s", mode => {
    const f = setup(), prior = {...periodFact("yoy"), direction: "decrease" as const};
    const source = evidence({
      run_ref:prior.run_ref,
      metric_descriptors:[{code:prior.metric_code,name:prior.metric_name,binding_ref:prior.binding_ref,
        base_name:prior.base_name,base_metric_code:prior.base_code,source_metric_code:prior.source_metric_code,value_basis:"较同期"}],
      evidence_items:[prior.ref, "peer"].map((ref, index) => ({type:"fact",ref,metric_code:prior.metric_code,
        value:"-10",org_code:index ? "B" : prior.org_code,org_name:index ? "同行" : prior.org_name,date:prior.date})),
      org_codes:[prior.org_code, "B"],
    });
    const answer = "机构样本";
    const sample = {paragraph:1,evidence_refs:[prior.ref,"peer"],chart_refs:[],
      displayed_refs:mode === "direction" ? [prior.ref] : []};
    const report = {kind:"business_report",status:"succeeded",public_answer:answer,run_refs:[prior.run_ref],
      report:{body_evidence:mode === "separate" ? [sample,{paragraph:2,evidence_refs:[prior.ref],chart_refs:[]}] : [sample]}};
    const history:AgentMessage[]=[source,report].map((details,index)=>({
      role:"toolResult",toolName:index?"analysis_answer":"metric_query",toolCallId:String(index),content:[],
      details,isError:false,timestamp:index,
    }));
    comparisonHistory.preparePreviousAnswerReferences(f.request,history,answer,[source]);
    expect(comparisonHistory.getPriorComparisonConclusions(f.request)).toEqual(mode === "sample" ? [] : [prior]);
  });

  it.each(["那次下滑怎么回事？", "解释上一轮的变动"])("compare 不能自动把历史同比改查环比：%s", async question => {
    const f = setup();
    f.request.originalMessage = question;
    const prior = {...periodFact("yoy"), direction: "decrease" as const};
    const source = evidence({
      run_ref:prior.run_ref,
      metric_descriptors:[{code:prior.metric_code,name:prior.metric_name,binding_ref:prior.binding_ref,
        base_name:prior.base_name,base_metric_code:prior.base_code,source_metric_code:prior.source_metric_code,value_basis:"较同期"}],
      evidence_items:[{type:"fact",ref:prior.ref,metric_code:prior.metric_code,value:"-10",
        org_code:prior.org_code,org_name:prior.org_name,date:prior.date}],
    });
    const answer = "总量较同期下降";
    const report = {kind:"business_report",status:"succeeded",public_answer:answer,run_refs:[prior.run_ref],
      report:{body_evidence:[{paragraph:1,evidence_refs:[prior.ref]}]}};
    const history:AgentMessage[]=[source,report].map((details,index)=>({
      role:"toolResult",toolName:index?"analysis_answer":"metric_query",toolCallId:String(index),content:[],
      details,isError:false,timestamp:index,
    }));
    comparisonHistory.preparePreviousAnswerReferences(f.request,history,answer,[source]);
    expect(comparisonHistory.getPriorComparisonConclusions(f.request)).toEqual([prior]);
    const change = {mode:"new", topic:"总量", attribution_request:true,
      time:{expression:prior.date}, organizations:{mode:"replace", scope:"named", names:[prior.org_code]}};
    await f.call("metric_search", {keywords: ["总量"]});
    const input = {purpose: question, method:"compare", metric_refs:["total"], comparisons:["mom"]};
    const missing = await f.call("metric_query", {...input, target_change: change});
    expect(missing.details).toMatchObject({code:"INQUIRY_ATTRIBUTION_REFS_REQUIRED",
      resolution:{comparison_conclusions:[{ref:prior.ref,period:"yoy"}]}});
    const selected = {...change, attribution_refs:[prior.ref]};
    const wrong = await f.call("metric_query", {...input, target_change: selected});
    expect(wrong.details).toMatchObject({code:"INQUIRY_ATTRIBUTION_SCOPE"});
    expect(wrong.details.resolution).not.toHaveProperty("attribution_refs");
    const empty = await f.call("metric_query", {...input, target_change: {
      ...change, attribution_refs: [], attribution_selection:"inherit",
    }});
    expect(empty.isError).toBe(true);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const result = await f.call("metric_query", {
      purpose:question,method:"observe", metric_refs:["one_yoy","two_yoy"], target_change: selected,
    });
    expect(result.details.inquiry_attribution_anchors).toEqual([{
      metric_code: prior.metric_code, org_code: prior.org_code, date: prior.date,
    }]);
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    expect(plan.steps.flatMap(s => s.metric_refs).sort()).toEqual(["signed:one_yoy","signed:total_yoy","signed:two_yoy"]);
  });
  it.each([{ref:undefined}, {ref:"unavailable"}])("缺选或无法核对的历史引用返回可选结论 %j", async ({ref}) => {
    const f = setup();
    const mock = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([periodFact("mom"),periodFact("yoy")]);
    try {
      const result = await f.call("metric_query", {...query, target_change: {mode:"new", topic:"新主题", attribution_request:true,
        ...(ref ? {attribution_refs:[ref]} : {})}});
      expect(result.details).toMatchObject({code:"INQUIRY_ATTRIBUTION_REFS_REQUIRED"});
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    } finally {mock.mockRestore();}
  });
});

describe("普通追问的执行目标绑定", () => {
  const goalQuery = { purpose: "读取余额", metric_refs: ["k1"], method: "observe" };

  it.each(["metric_query", "metric_availability"])("%s 首次错选目标外机构不锁定旧范围，纠正后首次取数仅查新机构", async name => {
    const f = fixture();
    const baseline = {
      version: 1 as const, ref: "prior", operationId: "previous", topic: "余额", sourceQuestion: "甲行余额",
      organizations: {codes: ["3201"], names: ["甲行"]}, required_metrics: [{metric_code: "M1"}],
      time: {date_selection: "exact", start: "2026-07-31", end: "2026-07-31"},
    };
    f.request.inquiryTargetContext = {version: 1, time_contract: 3, baseline};
    await f.call("metric_search", {keywords: ["余额"]});
    const input = name === "metric_query" ? goalQuery : {metric_refs: ["k1"]};
    const change = {mode: "update", base_ref: baseline.ref};
    const subset = await f.call(name, {...input, target_change: {
      ...change, required_metrics: [{metric_code: "M1", org_names: ["3200"]}],
    }});
    expect(subset.details).toMatchObject({code: "INQUIRY_TARGET_INVALID", validation_stage: "target_required_metrics"});
    expect(subset.details).not.toHaveProperty("inquiry_target_snapshot");
    const local = await f.call(name, {...input, scope: "named", org_names: ["3200"],
      target_change: {mode: "continue", base_ref: baseline.ref}});
    expect(local.details.code).toBe("INQUIRY_TARGET_SCOPE_CHANGED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect(f.backend.dataAvailability).not.toHaveBeenCalled();
    expect(local.details).not.toHaveProperty("inquiry_target_snapshot");
    const fixed = await f.call(name, {...input, target_change: {
      ...change, organizations: {mode: "replace", names: ["3200"]},
    }});
    expect(fixed.isError).not.toBe(true);
    expect(readInquiryTargetSnapshot(fixed.details.inquiry_target_snapshot)).toMatchObject({
      parentRef: baseline.ref, organizations: {codes: ["3200"]}, time: baseline.time, required_metrics: baseline.required_metrics,
    });
    if (name === "metric_query") {
      expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        org_codes: ["3200"], ...baseline.time, plan: {steps: [{metric_refs: [descriptor.binding_ref]}]},
      });
    } else {
      expect(f.backend.dataAvailability).toHaveBeenCalledOnce();
      expect(f.backend.dataAvailability.mock.calls[0]?.[0]).toMatchObject({org_codes: ["3200"]});
    }
  });

  it.each(["metric_query", "metric_availability"])("%s 首次局部名单解析未完成不冻结目标", async name => {
    const f = await declared();
    f.request.operationId = "next";
    f.request.inquiryTargetContext = {version: 1, time_contract: 3, baseline: f.baseline};
    f.backend.analysisExecute.mockClear();
    f.resolveOrganizations.mockImplementation(values => Promise.resolve(values.includes("未确定")
      ? {status: "needs_confirmation"}
      : {status: "resolved", value: {codes: values, names: values}}));
    const args = name === "metric_query" ? goalQuery : {metric_refs: ["k1"]};
    for (const local of [{scope: "named"}, {org_names: ["未确定"]}, {scope: "all_banks", org_names: ["3201"]}]) {
      const rejected = await f.call(name, {...args, ...local, target_change: {mode: "continue", base_ref: f.baseline.ref}});
      expect(rejected.isError).toBe(true);
      expect(rejected.details).not.toHaveProperty("inquiry_target_snapshot");
    }
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect(f.backend.dataAvailability).not.toHaveBeenCalled();
    const result = await f.call(name, {...args, target_change: {
      mode: "update", base_ref: f.baseline.ref, organizations: {mode: "replace", names: ["3201"]},
    }});
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.organizations.codes).toEqual(["3201"]);
  });
  it.each(["metric_query", "metric_availability"])("%s 实际发起后失败仍保留目标，不能借重试换机构", async name => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    await f.call("metric_search", {keywords: ["余额"]});
    const execute = name === "metric_query" ? f.backend.analysisExecute : f.backend.dataAvailability;
    execute.mockRejectedValueOnce(new BackendApiError(503, "服务不可用", "TEMPORARY_FAILURE"));
    const args = name === "metric_query" ? goalQuery : {metric_refs: ["k1"]};
    const submit = (org: string) => f.call(name, {...args, target_change: {
      mode: "new", topic: "余额", time: {expression: "2026-07-31"}, organizations: {mode: "replace", names: [org]},
    }});
    const failed = await submit("3200");
    expect(failed.isError).toBe(true);
    expect(readInquiryTargetSnapshot(failed.details.inquiry_target_snapshot)?.organizations.codes).toEqual(["3200"]);
    expect((await submit("3201")).details.code).toBe("INQUIRY_TARGET_CHANGED");
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[0].org_codes).toEqual(["3200"]);
  });
  it("同一目标的第二项单独取数失败，其他指标不能消除该缺口", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    f.backend.analysisCatalog.mockResolvedValue({items: [descriptor, secondDescriptor]});
    await f.call("metric_search", {keywords: ["余额"]});
    const first = await f.call("metric_query", {...goalQuery, target_change: {mode: "new", topic: "查询两项",
      time: {expression: "2026-07-31"}, organizations: {mode: "replace", scope: "named", names: ["3200"]}}});
    const target = readInquiryTargetSnapshot(first.details.inquiry_target_snapshot)!;
    expect(inquiryTargetCoverage(f.messages, target).complete).toBe(true);
    f.backend.analysisExecute.mockRejectedValueOnce(new BackendApiError(503, "服务不可用", "TEMPORARY_FAILURE"));
    const second = {...goalQuery, metric_refs: ["k2"]};
    const failed = await f.call("metric_query", second);
    expect(failed.isError).toBe(true);
    expect(inquiryTargetCoverage(f.messages, target)).toMatchObject({
      complete: false, missing_queries: [{org_code: "3200", metric_codes: ["M2"]}],
    });
    f.backend.analysisExecute.mockResolvedValueOnce(evidence({run_ref: "run-2", metric_descriptors: [secondDescriptor]}));
    await f.call("metric_query", second);
    expect(inquiryTargetCoverage(f.messages, target).complete).toBe(true);
    expect(f.backend.analysisExecute.mock.calls[1]?.[1]).toBe(f.backend.analysisExecute.mock.calls[2]?.[1]);
  });
  it("第一次参数校验失败不冻结错误机构，允许修正后首次执行", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    f.request.originalMessage = "查询余额";
    await f.call("metric_search", {keywords: ["余额"]});
    const change = (name: string) => ({mode: "new", topic: "余额", time: {expression: "2026-07-31"},
      organizations: {mode: "replace", scope: "named", names: [name]}});
    const bad = await f.call("metric_query", {...goalQuery, metric_refs: ["k999"], target_change: change("3201")});
    expect(bad.details.code).toBe("ANALYSIS_BINDING_INVALID");
    expect(bad.details).not.toHaveProperty("inquiry_target_snapshot");
    const fixed = await f.call("metric_query", {...goalQuery, target_change: change("3200")});
    expect(fixed.isError).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
  });
  it.each([
    {history: "yoy", periods: ["yoy", "mom"], explicit: false},
    {history: "mom", periods: ["ytd", "mom"], explicit: true},
  ])("历史只有 $history 时，本轮明确按多个基期取数并归因 $periods", async ({
    history, periods, explicit,
  }) => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    f.request.originalMessage = "重新比较两个期间的变化，并看下分项";
    f.resolveDate.mockResolvedValue({status: "resolved", value: {preset: "latest"}});
    const changes = ["较上月", "较同期", "较年初"].map((value_basis, i) => ({
      code: "D" + i, name: "余额" + value_basis, value_basis, base_metric_code: "M1",
      source_metric_code: "M1", base_name: "余额", binding_ref: "signed:D" + i,
    }));
    const old = history === "mom" ? changes[0] : changes[1];
    if (!old) throw new Error("缺少历史比较夹具");
    const spy = vi.spyOn(comparisonHistory, "getPriorComparisonConclusions").mockReturnValue([{
      ref: "last", run_ref: "previous", metric_code: old.code, metric_name: old.name,
      binding_ref: old.binding_ref, period: history === "mom" ? "mom" : "yoy", direction: "increase",
      base_name: "余额", base_code: "M1", source_metric_code: "M1",
      org_code: "3200", org_name: "甲行", date: "2026-07-31",
    }]);
    try {
      f.backend.analysisCatalog.mockResolvedValue({items: [{...descriptor, value_basis: "当日数"}]});
      await f.call("metric_search", {keywords: ["余额"]});
      f.backend.analysisExecute.mockResolvedValueOnce(evidence({followup_metrics: changes}));
      const args = {...query, method: "compare", metric_refs: ["M1"], comparisons: periods, date: "latest",
        target_change: {mode: "new", topic: "余额", time: {expression: "latest"},
          organizations: {mode: "replace", scope: "named", names: ["3200"]},
          attribution_request: true, chart_preference: "auto"}};
      if (explicit) {
        const rejected = await f.call("metric_query", {...args, target_change: {
          ...args.target_change, attribution_refs: ["last"], attribution_selection: "inherit",
        }});
        expect(rejected.details).toMatchObject({code: "INQUIRY_ATTRIBUTION_SCOPE"});
        expect(f.backend.analysisExecute).not.toHaveBeenCalled();
        expect(rejected.details.resolution).toMatchObject({comparison_conclusions: [{ref: "last", period: history}]});
      } else {
        const missing = await f.call("metric_query", args);
        expect(missing.details).toMatchObject({code: "INQUIRY_ATTRIBUTION_REFS_REQUIRED"});
        expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      }
      const first = await f.call("metric_query", {
        ...args, target_change: {...args.target_change, attribution_refs: []},
      });
      expect(first.isError, JSON.stringify(first.details)).not.toBe(true);
      expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        date_selection: "latest_snapshot",
        plan: {steps: [{method: "compare", metric_refs: ["signed:M1"], comparisons: [...periods].sort()}]},
      });
      const codes = history === "mom" ? ["D0", "D2"] : ["D0", "D1"];
      expect(first.details.inquiry_attribution_anchors).toEqual(
        codes.map(metric_code => ({metric_code, org_code: "3200", date: "2026-08-27"})),
      );
      expect(first.details).not.toHaveProperty("inquiry_attribution_metric_scope");
      expect(first.details.inquiry_chart_preference).toBe("auto");
      const follow = await f.call("metric_query", {...goalQuery, metric_refs: codes});
      expect(follow.isError, JSON.stringify(follow.details)).not.toBe(true);
      expect(follow.details).not.toHaveProperty("inquiry_scope_role");
    } finally {spy.mockRestore();}
  });

  it("首次比较兼归因用已签发的主项和期间，不让补查改变对象", async () => {
    const {baseline} = await declared();
    const f = fixture();
    f.request.operationId = "op-2";
    f.request.originalMessage = "比较上月和去年同期，解释变化";
    f.request.inquiryTargetContext = { version: 1, baseline };
    const changes = ["较上月", "较同期", "较年初"].map((value_basis, i) => ({
      code: "D" + i, name: "余额" + value_basis, value_basis, base_metric_code: "M1",
      source_metric_code: "M1", base_name: "余额", binding_ref: "signed:D" + i,
    }));
    f.backend.analysisExecute.mockResolvedValueOnce(evidence({followup_metrics: changes}));
    await f.call("metric_search", {keywords: ["余额"]});
    const first = await f.call("metric_query", {...goalQuery, method: "compare", comparisons: ["mom", "yoy"],
      target_change: {mode: "continue", base_ref: baseline.ref, attribution_request: true}});
    expect(first.details.inquiry_attribution_anchors).toEqual(["D0", "D1"].map(metric_code =>
      ({metric_code, org_code: "3200", date: "2026-08-27"})));
    const extra = await f.call("metric_query", {...goalQuery, metric_refs: ["D0", "D1", "D2"]});
    expect(extra.details.code).toBe("INQUIRY_COMPARISON_PERIODS_REQUIRED");
    const follow = await f.call("metric_query", {...goalQuery, metric_refs: ["D0", "D1"]});
    expect(follow.isError).not.toBe(true);
    expect(follow.details).not.toHaveProperty("inquiry_attribution_anchors");
  });

  it("换机构后显式声明的正式变化是独立取值，无需再对增量做二次比较", async () => {
    const {baseline} = await declared();
    const f = fixture();
    f.request.operationId = "op-2";
    f.request.inquiryTargetContext = {version:1,baseline};
    const metrics = ["较上月","较同期"].map((value_basis,i) => ({
      code:"D"+i,name:"余额"+value_basis,source_metric_code:"M1",base_name:"余额",
      base_metric_code:"M1",value_basis,binding_ref:"signed:D"+i,
    }));
    f.backend.analysisCatalog.mockResolvedValue({items:metrics});
    await f.call("metric_search",{keywords:["余额"]});
    const reply = await f.call("metric_query",{...goalQuery,metric_refs:["D0","D1"],
      target_change:{mode:"update",base_ref:baseline.ref,
        organizations:{mode:"replace",scope:"named",names:["3200"]},
        required_metrics:metrics.map(m => ({metric_code:m.code}))}});
    expect(reply.isError, JSON.stringify(reply.details)).not.toBe(true);
    const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    expect(plan.steps.flatMap(step=>step.metric_refs)).toEqual(["signed:D0","signed:D1"]);
    expect(plan.steps[0]).not.toHaveProperty("comparisons");
  });

  it.each([
    {question:"和上个月、去年同期比较呢", periods:["mom","yoy"], selected:["D1","D2"]},
    {question:"都对比一下，包括年初", periods:["mom","yoy","ytd"], selected:["D1","D2","D3"]},
    {question:"今年以来变化如何", periods:["ytd"], selected:["D3"]},
  ])("读取同一指标多个正式比较候选时只取本轮选定期间 $question", async ({question,periods,selected}) => {
    const {baseline} = await declared();
    const f = fixture();
    f.request.operationId = "op-2";
    f.request.originalMessage = question;
    f.request.inquiryTargetContext = {version:1,baseline};
    f.backend.analysisCatalog.mockResolvedValue({items:["较上月","较同期","较年初"].map((basis,i) => ({
      code:"D"+(i+1),name:"余额"+basis,source_metric_code:"DEPOSIT",base_name:"余额",value_basis:basis,binding_ref:"signed:D"+(i+1),
    }))});
    await f.call("metric_search",{keywords:["余额"]});
    const input = {...goalQuery,metric_refs:["D1","D2","D3"],target_change:{mode:"continue",base_ref:baseline.ref}};
    const incomplete = await f.call("metric_query",input);
    expect(incomplete.details.code).toBe("INQUIRY_COMPARISON_PERIODS_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const actual = await f.call("metric_query",{...input,comparisons:periods});
    expect(actual.isError, JSON.stringify(actual.details)).not.toBe(true);
    const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    expect(plan.steps.flatMap(step=>step.metric_refs)).toEqual(selected.map(code=>"signed:"+code));
    expect(plan.steps[0]).not.toHaveProperty("comparisons");
  });
  it.each([
    { question: "为什么啊", request: true, expected: "为什么啊" },
    { question: "这些变化主要来自哪些分项？", request: true, expected: "这些变化主要来自哪些分项？" },
    { question: "两家余额较上月变化的原因是什么？", request: true, expected: "两家余额较上月变化的原因是什么？" },
    { question: "只看本期余额，不用分析原因", request: false, expected: undefined },
    { question: "为什么啊？", request: true, expected: "为什么啊？" },
    { question: "同比环比如何，是什么原因导致的？", request: "是什么原因导致的", expected: "是什么原因导致的" },
    { question: "同比环比如何？", request: "是什么原因导致的", expected: undefined },
    { question: "同比环比如何？", request: undefined, expected: undefined },
  ])("归因声明仅绑定本轮用户输入：$question / $request", async ({question, request, expected}) => {
    const { baseline } = await declared();
    const f = fixture();
    f.request.originalMessage = question;
    f.request.operationId = "op-2";
    f.request.inquiryTargetContext = { version: 1, baseline };
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", { ...goalQuery, target_change: {
      mode: "continue", base_ref: baseline.ref,
      chart_preference: "none",
      ...(request !== undefined ? { attribution_request: request } : {}),
    } });
    expect(result.isError).not.toBe(true);
    const target = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)!;
    expect(target).not.toHaveProperty("attribution_request");
    expect(target).not.toHaveProperty("chart_preference");
    expect(result.details.inquiry_chart_preference).toBe("none");
    await f.call("metric_availability", { metric_refs: ["k1"] });
    expect(currentInquiryAttributionRequest(f.messages, target.operationId)).toBe(expected);
    expect(currentInquiryAnswerIntent(f.messages, target.operationId).chartPreference).toBe("none");
    expect(currentInquiryAttributionRequest(f.messages, "other-operation")).toBeUndefined();
    const next = fixture([...f.messages, { role: "user", content: "换到六月末", timestamp: 2 }]);
    next.request.originalMessage = "换到六月末";
    next.request.operationId = "op-3";
    next.request.inquiryTargetContext = { version: 1, baseline: target };
    await next.call("metric_search", { keywords: ["余额"] });
    const followup = await next.call("metric_query", { ...goalQuery, target_change: {
      mode: "update", base_ref: target.ref, date: "2026-06-30",
    } });
    expect(followup.isError).not.toBe(true);
    expect(currentInquiryAttributionRequest(next.messages, next.request.operationId)).toBeUndefined();
    expect(followup.details).not.toHaveProperty("inquiry_chart_preference");
    expect(currentInquiryAnswerIntent(next.messages, next.request.operationId).chartPreference).toBeUndefined();
  });
  it("先查数再问为什么啊，正式取数回执将本轮主项引用送入归因图", async () => {
    const first = await declared();
    const question = "为什么啊";
    const f = fixture([...first.messages, {role: "user", content: question, timestamp: 2}]);
    f.request.originalMessage = question;
    f.request.operationId = "op-followup";
    f.request.inquiryTargetContext = {version: 1, baseline: first.baseline};
    const day = "2026-07-31";
    const metric = {...descriptor, name: "测试余额较上月", value_basis: "较上月"};
    const ref = "run-followup.f1";
    f.backend.analysisCatalog.mockResolvedValue({items: [metric]});
    f.backend.analysisExecute.mockResolvedValue(evidence({
      run_ref: "run-followup", scope_id: f.request.operationId, analysis_date: day,
      date_selection: "exact", requested_start: day, requested_end: day,
      metric_descriptors: [metric], evidence_items: [{...evidence().evidence_items[0], ref,
        date: day, metric_name: metric.name, org_name: "测试机构", value: "-100", display: "-100元"}],
    }));
    const analysisReport = vi.fn<BackendClient["analysisReport"]>().mockResolvedValue({
      kind: "business_report", status: "succeeded", public_answer: "余额较上月减少100元。",
      report: {summary: "余额较上月减少100元。", body_evidence: [{paragraph: 1, evidence_refs: [ref]}]},
    });
    f.request.backend.analysisReport = analysisReport;
    await f.call("metric_search", {keywords: [metric.name]});
    const query = await f.call("metric_query", {...goalQuery, target_change: {
      mode: "continue", base_ref: first.baseline.ref, attribution_request: true,
    }});
    expect(query.isError, JSON.stringify(query.content)).not.toBe(true);
    await executeInquiryReport({diagnosis: "余额较上月{{e1.v1|change}}。",
      charts: [{type: "lineage", evidence_refs: ["e1.v1"]}]}, f.request);
    expect(analysisReport.mock.calls[0]?.[0]).toMatchObject({
      presentation: {profile: "diagnostic"}, lineage_ref: ref,
    });
  });

  it.each([
    { selection: "latest_common", expected: "latest_common", subsetNeedsQuery: true },
    { selection: "latest", expected: "latest_snapshot", subsetNeedsQuery: false },
  ])("$selection 按所选时点策略执行，按指标子集复查时保留日期语义", async ({selection, expected, subsetNeedsQuery}) => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 2};
    f.resolveDate.mockResolvedValue({status: "resolved", value: {preset: "latest"}});
    const metrics = [descriptor, secondDescriptor];
    f.backend.analysisCatalog.mockResolvedValue({items: metrics});
    f.backend.analysisExecute.mockImplementation(async (payload, key) => {
      const plan = payload.plan as AnalysisPlan;
      const requested = metrics.filter(metric => plan.steps[0]?.metric_refs.includes(metric.binding_ref));
      return evidence({
        run_ref: `analysis:${key}`, complete: true, plan, metric_descriptors: requested,
        evidence_items: requested.map(metric => ({
          ref: `fact:${metric.code}`, type: "fact", metric_code: metric.code, org_code: "3200",
          date: metric.code === "M2" || (payload.date_selection === "latest_common" && requested.length === 2)
            ? "2026-07-31" : "2026-08-27",
          unit: "元", value: "100", display: "100元",
        })),
      });
    });
    await f.call("metric_search", {keywords: ["余额", "收入"]});
    const args = {
      purpose: "读取余额和收入", metric_refs: ["k1", "k2"], method: "observe", date: "latest",
      target_change: {
        mode: "new", topic: "余额和收入", time: {expression: "最近一期"}, selection,
        organizations: {mode: "replace", scope: "named", names: ["3200"]},
      },
    };
    const tool = createInquiryQueryTools().find(item => item.name === "metric_query")!;
    validateToolArguments(tool, {type: "toolCall", id: "latest-query", name: tool.name, arguments: args});
    const result = await f.call("metric_query", args);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      date_selection: expected, org_codes: ["3200"],
      plan: {steps: [{metric_refs: ["signed:M1", "signed:M2"]}]},
    });
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.time.date_selection).toBe(expected);

    await f.call("metric_availability", {metric_refs: ["k1", "k2"]});
    expect(f.backend.dataAvailability.mock.calls.at(-1)?.[0].match).toBe(selection === "latest_common" ? "all" : "any");

    // 两项共同的最后一期可能早于其中一项的最后一期。
    const subset = await f.call("metric_query", goalQuery);
    expect(subset.isError, JSON.stringify(subset.content)).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(subsetNeedsQuery ? 2 : 1);
    if (subsetNeedsQuery)
      expect(subset.details.evidence_items).toEqual([expect.objectContaining({metric_code: "M1", date: "2026-08-27"})]);
  });

  it("按授权集合扣除已解析机构后排名，显式全体、下一轮和重试不能恢复被排除成员", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    await f.call("metric_search", { keywords: ["余额"] });
    const scope = { kind: "authorized_cohort", cohort: "rural_commercial_banks", exclude_codes: ["3201"] };
    f.backend.resolveOrganizationScope.mockResolvedValue({
      status: "resolved", value: { codes: ["3200"], names: ["测试机构"], scope, scope_fingerprint: "subset" },
    });
    const organizations = { mode: "replace", scope: "all_banks", exclude_names: ["测试分行"] };
    const first = await f.call("metric_query", { ...goalQuery, method: "ranking", scope: "all_banks",
      target_change: { mode: "new", topic: "余额排名", date: "2026-07-31", organizations } });
    expect(first.isError).not.toBe(true);
    expect(f.resolveOrganizations).toHaveBeenCalledWith(["测试分行"]);
    expect(f.backend.resolveOrganizationScope).toHaveBeenCalledWith(expect.objectContaining(scope), expect.anything());
    const baseline = readInquiryTargetSnapshot(first.details.inquiry_target_snapshot)!;
    expect(baseline.organizations).toMatchObject({ codes: ["3200"], scope });
    expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
      org_codes: [], organization_scope: scope, scope_fingerprint: "subset" });
    const next = fixture();
    next.request.inquiryTargetContext = { version: 1, baseline };
    await next.call("metric_search", { keywords: ["余额"] });
    next.backend.resolveOrganizationScope.mockResolvedValue({
      status: "resolved", value: { codes: ["3200"], names: ["测试机构"], scope, scope_fingerprint: "renewed" },
    });
    await next.call("metric_query", { ...goalQuery, method: "ranking",
      target_change: { mode: "continue", base_ref: baseline.ref } });
    expect(next.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
      org_codes: [], organization_scope: scope, scope_fingerprint: "renewed" });
    const scopeCalls = next.backend.resolveOrganizationScope.mock.calls.length;
    await next.call("metric_availability", { metric_refs: ["k1"], scope: "all_banks" });
    expect(next.backend.resolveOrganizationScope.mock.calls.length).toBeGreaterThan(scopeCalls);
    expect(next.backend.dataAvailability.mock.calls.at(-1)?.[0]).toMatchObject({org_codes: ["3200"]});
  });
  it("排除项仅部分识别时不签发全范围排名", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    await f.call("metric_search", { keywords: ["余额"] });
    f.resolveOrganizations.mockResolvedValue({
      status: "ambiguous", metadata: { partialMembers: { codes: ["3201"], names: ["测试分行"] },
        issues: [{ rawValue: "同名行" }] },
    });
    const result = await f.call("metric_query", { ...goalQuery, method: "ranking",
      target_change: { mode: "new", topic: "余额排名", date: "2026-07-31",
        organizations: { mode: "replace", scope: "all_banks", exclude_names: ["测试分行", "同名行"] } } });
    expect(result.details).toMatchObject({ code: "ANALYSIS_SCOPE_UNRESOLVED" });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });
  async function declared() {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", {
      ...goalQuery,
      target_change: {
        mode: "new",
        topic: "存款余额",
        date: "2026-07-31",
        organizations: { mode: "replace", scope: "named", names: ["3200"] },
      },
    });
    const baseline = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)!;
    return { ...f, baseline };
  }
  it("按最新有效日取月度趋势，窗口参与复用键，保留原值查询和明确日期的边界", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    await f.call("metric_search", { keywords: ["余额"] });
    f.resolveDate.mockResolvedValue({status: "resolved", value: {preset: "latest"}});
    const trend = {...goalQuery, method: "trend", trend_window: 4};
    const first = await f.call("metric_query", {...trend, target_change: {
      mode: "new", topic: "月度余额", time: null, selection: "latest",
      organizations: {mode: "replace", scope: "named", names: ["3200"]},
    }});
    expect(first.isError).not.toBe(true);
    await f.call("metric_query", trend);
    await f.call("metric_query", {...trend, trend_window: "year_to_date"});
    expect(f.backend.analysisExecute.mock.calls.map(([payload]) => payload)).toMatchObject([
      {date_selection: "latest_snapshot", trend_window: 4},
      {date_selection: "latest_snapshot", trend_window: "year_to_date"},
    ]);
    expect((await f.call("metric_query", {...trend, method: "observe"})).isError).toBe(true);
    f.resolveDate.mockResolvedValue({status: "resolved", value: {start: "2026-03-01", end: "2026-03-31"}});
    expect((await f.call("metric_query", {...trend, date: "三月"})).isError).toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });
  it.each([6, "year_to_date"])("换机构沿用相对趋势窗口 %s，改期或普通取值不套用", async trend_window => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    await f.call("metric_search", {keywords: ["余额"]});
    f.resolveDate.mockResolvedValue({status: "resolved", value: {preset: "latest"}});
    const first = await f.call("metric_query", {...goalQuery, method: "trend", trend_window, target_change: {
      mode: "new", topic: "月度余额", time: null, selection: "latest",
      organizations: {mode: "replace", scope: "named", names: ["3200"]},
    }});
    const baseline = readInquiryTargetSnapshot(first.details.inquiry_target_snapshot)!;
    expect(baseline.trend_window).toBe(trend_window);
    for (const method of ["trend", "observe", "dated"]) {
      const next = fixture();
      next.request.operationId = "next";
      next.request.inquiryTargetContext = {version: 1, time_contract: 3, baseline};
      await next.call("metric_search", {keywords: ["余额"]});
      const dated = method === "dated";
      next.resolveDate.mockResolvedValue({status: "resolved", value: dated
        ? {start: "2026-01-01", end: "2026-03-31"} : {preset: "latest"}});
      const result = await next.call("metric_query", {...goalQuery, method: dated ? "trend" : method,
        target_change: {mode: "update", base_ref: baseline.ref,
          organizations: {mode: "replace", scope: "named", names: ["3201"]},
          ...(dated ? {time: {expression: "一季度"}} : {selection: "latest"})}});
      expect(result.isError).not.toBe(true);
      expect(next.backend.analysisExecute.mock.calls[0]?.[0].trend_window).toBe(method === "trend" ? trend_window : undefined);
      expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.trend_window)
        .toBe(method === "trend" ? trend_window : undefined);
    }
  });
  it("截至指定日的趋势再次按相对月份取数时仍传入本轮原问", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1, time_contract: 3 };
    f.request.originalMessage = "截至2026年8月27日，测试机构近6个月存款趋势如何？";
    await f.call("metric_search", { keywords: ["余额"] });
    const calendar = { start: "2026-03-01", end: "2026-08-27" };
    f.resolveDate.mockResolvedValue({ status: "resolved", value: calendar });
    const trend = { ...goalQuery, method: "trend" };
    const first = await f.call("metric_query", { ...trend, target_change: {
      mode: "new", topic: "存款趋势", time: { expression: "截至2026年8月27日近6个月" },
      selection: "latest_in_range", organizations: { mode: "replace", scope: "named", names: ["3200"] },
    } });
    expect(first.isError).not.toBe(true);
    const retry = await f.call("metric_query", { ...trend, date: "近6个月" });
    expect(retry.isError).not.toBe(true);
    expect(f.backend.resolveBusinessField.mock.calls.filter(([entity]) => entity === "date")
      .map(([, values, , , options]) => [values[0], options?.source_question])).toEqual([
      ["截至2026年8月27日近6个月", f.request.originalMessage], ["近6个月", f.request.originalMessage],
    ]);
    expect(f.backend.analysisExecute.mock.calls.map(([payload]) => payload)).toMatchObject([
      { ...calendar, date_selection: "latest_in_range" }, { ...calendar, date_selection: "available_in_range" },
    ]);
  });
  it.each(["order", "values", "conflict"])("同日机构原值可比高低，不给列数或冲突要求添加比较期 %s", async variant => {
    const f = fixture();
    f.request.inquiryTargetContext = {version:1, time_contract:3};
    await f.call("metric_search", {keywords:["余额"]});
    const day = "2026-07-31", names = ["3200","3201"];
    const relation = variant === "values" ? {} : {relation:"order"};
    const result = await f.call("metric_query", {...goalQuery, method:"compare", target_change:{
      mode:"new", topic:"余额", time:{expression:day}, organizations:{mode:"replace", scope:"named", names},
      required_metrics:[{metric_code:"M1", ...relation, ...(variant === "conflict" ? {comparisons:["ytd"]} : {})}],
    }});
    if (variant !== "order") {
      expect(result.isError).toBe(true);
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    } else {
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(result.details.inquiry_target_snapshot).toMatchObject({required_metrics:[{metric_code:"M1",relation:"order"}]});
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({start:day, end:day, org_codes:names,
        plan:{steps:[{method:"observe", metric_refs:["signed:M1"]}]}});
    }
  });
  it("同一机构两个离散日期比较高低只按两个原值，不隐式扩展为另一个基期", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = {version:1,time_contract:3};
    await f.call("metric_search", {keywords:["余额"]});
    const dates = ["2026-05-31", "2026-07-31"];
    const interval = {start:"2026-05-31", end:"2026-07-31", dates};
    f.resolveDate.mockResolvedValue({status:"resolved", value:interval});
    f.request.originalMessage = dates.join("和") + "，哪个日期余额更高？";
    const result = await f.call("metric_query", {...goalQuery,method:"compare",target_change:{
      mode:"new",topic:"余额",time:{expression:dates.join("和")},organizations:{mode:"replace",scope:"named",names:["3200"]},
      required_metrics:[{metric_code:"M1",relation:"order"}],
    }});
    expect(result.isError,JSON.stringify(result.content)).not.toBe(true);
    expect(result.details.inquiry_target_snapshot).toMatchObject({required_metrics:[{metric_code:"M1",relation:"order"}]});
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({...interval,date_selection:"exact",
      plan:{steps:[{method:"observe",metric_refs:["signed:M1"]}]}});
  });
  it.each(["direct", "fixed", "rate", "published", "missing"] as const)(
    "两期观测的高低按实际日期，不把固定基期、变化率或仅要求发布值改作原值 %s", async variant => {
      const f = fixture();
      f.request.inquiryTargetContext = {version:1,time_contract:3};
      f.backend.analysisCatalog.mockResolvedValue({items:[{...descriptor, value_basis:"较年初",
        comparison_period:"ytd", base_metric_code:"M0"}],total:1});
      await f.call("metric_search", {keywords:["余额"]});
      const dates = ["2026-05-31", "2026-07-31"];
      const interval = {start:"2026-05-31", end:"2026-07-31", dates};
      f.resolveDate.mockResolvedValue({status:"resolved",value:variant==="missing" ?
        {start:"2026-05-31",end:"2026-05-31"} : interval});
      const expression = variant==="missing" ? "2026-05-31" : dates.join("和");
      f.request.originalMessage = expression + "，哪个日期的较年初增量更高？";
      const result = await f.call("metric_query", {...goalQuery,method:"observe",target_change:{
        mode:"new",topic:"比较两个时点的增量",time:{expression},
        organizations:{mode:"replace",scope:"named",names:["3200"]},
        required_metrics:[{metric_code:"M1",relation:"order",
          comparison_basis:variant==="published" ? "published" : "period_values",
          ...(variant==="fixed" ? {comparisons:["ytd"]} : {}),
          ...(variant==="rate" ? {comparison_role:"rate"} : {})}],
      }});
      if (variant!=="direct") {
        expect(result.isError).toBe(true);
        expect(f.backend.analysisExecute).not.toHaveBeenCalled();
        return;
      }
      expect(result.isError,JSON.stringify(result.content)).not.toBe(true);
      expect(result.details).toHaveProperty("inquiry_target_snapshot.required_metrics",[{metric_code:"M1",relation:"order"}]);
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({...interval,date_selection:"exact",
        plan:{steps:[{method:"observe",metric_refs:["signed:M1"]}]}});
    });
  it("新期间契约执行原范围，局部比较期不改主目标", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1, time_contract: 2 };
    await f.call("metric_search", { keywords: ["余额"] });
    const calendar = { start: "2026-01-01", end: "2026-06-30" };
    f.backend.resolveBusinessField.mockImplementation((entity, values, _options, _year, _source, modelValue) =>
      Promise.resolve(entity === "organization"
        ? { status: "resolved", value: { codes: values, names: values } }
        : { status: "resolved", value: modelValue ?? { start: values[0], end: values[0] } }));
    const result = await f.call("metric_query", {
      ...goalQuery,
      target_change: { mode: "new", topic: "存款余额", time: { expression: "上半年", calendar },
        selection: "latest_in_range", organizations: { mode: "replace", scope: "named", names: ["3200"] } },
    });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({ ...calendar, date_selection: "latest_in_range" });
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.time_request)
      .toEqual({ expression: "上半年", calendar });
    const compared = await f.call("metric_query", { ...goalQuery, date: "2025-12-31" });
    expect(compared.isError, JSON.stringify(compared.content)).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({ start: "2025-12-31", end: "2025-12-31" });
    expect(readInquiryTargetSnapshot(compared.details.inquiry_target_snapshot)?.time).toMatchObject(calendar);
  });
  it.each([
    {expression: "最近一期", value: {preset: "latest"}, wrong: "latest_in_range", right: "latest", selected: "latest_snapshot"},
    {expression: "上半年", value: {start: "2026-01-01", end: "2026-06-30"}, wrong: "latest", right: "latest_in_range", selected: "latest_in_range"},
  ])("策略与已解析期间冲突时保留结果，修正策略后按原期间取数：$expression", async ({expression, value, wrong, right, selected}) => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 2};
    await f.call("metric_search", {keywords: ["余额"]});
    f.resolveDate.mockResolvedValue({status: "resolved", value});
    const change = {mode: "new", topic: "余额", time: {expression},
      organizations: {mode: "replace", scope: "named", names: ["3200"]}};
    const rejected = await f.call("metric_query", {...goalQuery, target_change: {...change, selection: wrong}});
    expect(rejected.details).toMatchObject({code: "INQUIRY_TARGET_INVALID", correction_fields: ["target_change"],
      validation_stage: "target_time_selection", resolution: {status: "resolved", expression, value}});
    expect(JSON.parse(rejected.content[0].text)).toMatchObject({resolution: {expression, value}});
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const fixed = await f.call("metric_query", {...goalQuery, target_change: {...change, selection: right}});
    expect(fixed.isError, JSON.stringify(fixed.content)).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({date_selection: selected});
  });

  it("新运行不能通过旧date入口跳过原期间声明", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1, time_contract: 2 };
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", { ...goalQuery, target_change: {
      mode: "new", topic: "存款余额", date: "latest",
      organizations: { mode: "replace", scope: "named", names: ["3200"] },
    } });
    expect(result.details).toMatchObject({ code: "INQUIRY_TARGET_INVALID", validation_stage: "target_time_contract" });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });
  it.each(["target", "local", "legacy"])(
    "日期换算通过服务端解析后执行原期间，不回退最新：%s",
    async (mode) => {
      const f = mode === "local" ? await declared() : fixture();
      if (mode === "target") f.request.inquiryTargetContext = { version: 1 };
      if (mode !== "local") await f.call("metric_search", { keywords: ["余额"] });
      const calendar = { start: "2026-01-01", end: "2026-10-31" };
      f.backend.resolveBusinessField.mockImplementation(
        (entity, values, _options, _year, _source, modelValue) => {
          if (entity === "organization")
            return Promise.resolve({ status: "resolved", value: { codes: values, names: values } });
          return Promise.resolve(
            modelValue
              ? { status: "resolved", value: modelValue, metadata: { resolution_source: "model" } }
              : { status: "invalid", metadata: { reason: "unsupported_expression" } },
          );
        },
      );
      const dateInput = { date: "今年以来", date_calendar: calendar };
      const result = await f.call("metric_query", {
        ...query,
        ...(mode === "target"
          ? {
              target_change: {
                mode: "new",
                topic: "存款余额",
                organizations: { mode: "replace", scope: "named", names: ["3200"] },
                ...dateInput,
              },
            }
          : dateInput),
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
        ...calendar,
        org_codes: ["3200"],
      });
      expect(result.details.inquiry_date).toMatchObject(calendar);
      if (mode === "target")
        expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.time).toMatchObject(
          calendar,
        );
      if (mode === "local")
        expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.time).toMatchObject(
          { start: "2026-07-31", end: "2026-07-31" },
        );
    },
  );
  it.each(["unsupported_expression", "invalid_calendar", "incomplete_range"])(
    "主目标日期失败保留原因和修正字段，不执行或锁定错误目标：%s",
    async (reason) => {
      const f = fixture();
      f.request.inquiryTargetContext = { version: 1 };
      await f.call("metric_search", { keywords: ["余额"] });
      f.resolveDate.mockResolvedValue({ status: "invalid", metadata: { reason } });
      const result = await f.call("metric_query", {
        ...query,
        target_change: {
          mode: "new",
          topic: "存款余额",
          date: "原期间",
          date_calendar: { start: "2026-01-01", end: "2026-10-31" },
          organizations: { mode: "replace", scope: "named", names: ["3200"] },
        },
      });
      expect(result).toMatchObject({
        isError: true,
        details: {
          code: "ANALYSIS_DATE_UNRESOLVED",
          validation_stage: "target_date",
          correction_fields: ["target_change"],
        },
      });
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        resolution: { expression: "原期间", metadata: { reason } },
      });
      expect(result.details.inquiry_target_snapshot).toBeUndefined();
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    },
  );
  it("局部日期失败保留原目标并明确只修正本次日期", async () => {
    const f = await declared();
    f.resolveDate.mockResolvedValue({
      status: "invalid",
      metadata: { reason: "unsupported_expression" },
    });
    const result = await f.call("metric_query", { ...goalQuery, date: "原期间" });
    expect(result.details).toMatchObject({
      code: "ANALYSIS_DATE_UNRESOLVED",
      correction_fields: ["date", "date_calendar"],
      validation_stage: "query_date",
    });
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      resolution: { expression: "原期间", metadata: { reason: "unsupported_expression" } },
    });
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.time).toEqual(
      f.baseline.time,
    );
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });
  it.each(["local", "legacy"])("日期换算不能脱离原表达独立改变取数：%s", async (mode) => {
    const f = mode === "local" ? await declared() : fixture();
    if (mode === "legacy") await f.call("metric_search", { keywords: ["余额"] });
    const before = f.backend.analysisExecute.mock.calls.length;
    const result = await f.call("metric_query", {
      ...query,
      date_calendar: { start: "2026-01-01", end: "2026-10-31" },
    });
    expect(result).toMatchObject({
      isError: true,
      details: { code: "ANALYSIS_DATE_UNRESOLVED", correction_fields: ["date", "date_calendar"] },
    });
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(before);
  });
  it.each([
    {question: "查上个月月末，也就是上上个月月末的余额", source: "model", accepted: false},
    {question: "查上个月月末和上上个月月末的余额", source: "model", accepted: true},
    {question: "查上个月月末，也就是上上个月月末的余额", source: "deterministic", accepted: false},
    {question: "余额日期在上个月月末或上上个月月末，先确认", source: "deterministic", accepted: false},
    {question: "分别查上个月月末、上上个月月末的余额", source: "deterministic", accepted: true},
    {question: "查10月末、11月末的余额", source: "deterministic", accepted: true},
  ])("新目标多点换算保留原问中时点的关系：$source $question", async ({question, source, accepted}) => {
    const f = fixture();
    f.request.originalMessage = question;
    f.request.inquiryTargetContext = {version: 1, time_contract: 2};
    await f.call("metric_search", {keywords: ["余额"]});
    const calendar = {start: "2026-10-31", end: "2026-11-30", dates: ["2026-10-31", "2026-11-30"]};
    f.resolveDate.mockResolvedValue({status: "resolved", value: calendar, metadata: {resolution_source: source}});
    const result = await f.call("metric_query", {...goalQuery, target_change: {mode: "new", topic: "余额",
      organizations: {mode: "replace", scope: "named", names: ["3200"]},
      time: {expression: "上个月月末和上上个月月末", calendar}, selection: "exact"}});
    if (accepted) {
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    } else {
      expect(result.details).toMatchObject({code: "ANALYSIS_DATE_UNRESOLVED", resolution_status: "needs_confirmation"});
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    }
  });
  it.each([
    {question: "同一天的对公存款呢？", change: {mode: "continue"}, expected: "ambiguous"},
    {question: "同一天的对公存款呢？", change: {mode: "update", time: {expression: "2026-07-31"}}, expected: "exact"},
    {question: "对公存款最新一期呢？", change: {mode: "update", selection: "latest"}, expected: "latest_snapshot"},
    {question: "对公存款呢？", change: {mode: "update", selection: "latest"}, expected: "latest_snapshot"},
  ])("跨轮动态期间须区分实际日与重新取数：$question（$expected）", async ({question, change, expected}) => {
    const f = fixture();
    f.request.originalMessage = question;
    if (expected === "latest_snapshot") f.resolveDate.mockResolvedValue({status: "resolved", value: {preset: "latest"}});
    f.request.inquiryTargetContext = {version: 1, time_contract: 3, baseline: {
      version: 1, ref: "previous", operationId: "previous-turn", topic: "各项存款", sourceQuestion: "最近的各项存款？",
      organizations: {codes: ["3200"], names: ["3200"]}, time: {date_selection: "latest_snapshot", anchor_date: "2025-01-21"},
    }};
    await f.call("metric_search", {keywords: ["余额"]});
    const result = await f.call("metric_query", {...query, target_change: {...change, base_ref: "previous"}});
    if (expected === "ambiguous") {
      expect(result.details).toMatchObject({code: "INQUIRY_TARGET_INVALID", validation_stage: "target_followup_time"});
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    } else {
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({date_selection: expected,
        ...(expected === "exact" ? {start: "2026-07-31", end: "2026-07-31"} : {anchor_date: businessDate()})});
    }
  });
  it.each(["continue", "update", "latest", "other-day", "comparison", "hidden", "null", "partial", "wrong-target", "different-days", "omitted", "other-org",
    "implicit", "implicit-extra", "implicit-wrong", "implicit-foreign", "implicit-partial", "implicit-empty", "implicit-mixed"])(
    "上轮已交付的完整单日才可作为跨轮默认日，重新取最新仍重新解析 %s", async variant => {
      const f = fixture();
      const baseline = {version:1 as const, ref:"previous", operationId:"op-0", topic:"余额", sourceQuestion:"最近的余额",
        organizations:{codes:["3200"], names:["3200"]},
        ...(variant.startsWith("implicit") ? {} : {required_metrics:[{metric_code:"M1",
          ...(variant === "comparison" ? {comparisons:["mom" as const]} : {})}]}),
        time:{date_selection:"latest_snapshot", anchor_date:"2026-11-01"}};
      f.request.originalMessage = variant === "latest" ? "重新查下最新数据" : "还是刚才那一期";
      f.request.inquiryTargetContext = {version:1, time_contract:3, baseline};
      const day = "2026-08-27";
      const source = evidence({execution_turn_id:baseline.operationId, inquiry_target_snapshot:baseline,
        date_selection:"latest_snapshot", result_completeness:"complete", complete:true, actual_dates:variant === "different-days" ? [day,"2026-08-26"] : [day],
        evidence_items:[{type:"fact", ref:"a", org_code:variant === "other-org" ? "3100" : "3200", metric_code:"M1",
          date:day, role:"current", value:variant === "null" ? null : "0"},
          ...(variant === "different-days" ? [{type:"fact", ref:"b", org_code:"3200", metric_code:"M1",
            date:"2026-08-26", role:"current", value:"1"}] : [])]});
      const answer = "上次取数";
      const report = {kind:"business_report", status:"succeeded", execution_turn_id:baseline.operationId, public_answer:answer,
        result_completeness:["partial","comparison"].includes(variant) ? "partial" : "complete", run_refs:[source.run_ref],
        target_coverage:{target_ref:variant === "wrong-target" ? "previous-other" : baseline.ref,
          complete:variant !== "implicit-partial",
          ...(variant.startsWith("implicit") ? {required_observations:[{
            metric_code:variant === "implicit-wrong" ? "M2" : "M1",
            org_codes:variant === "implicit-empty" ? [] : variant === "implicit-foreign" ? ["other"] : ["3200"],
            ...(variant === "implicit-mixed" ? {comparisons:["yoy"]} : {}),
          }, ...(variant === "implicit-extra" ? [{metric_code:"M2",org_codes:["3200"]}] : [])]} : {})},
        report:{body_evidence:[{paragraph:1, evidence_refs:["a","b"], ...(variant === "hidden" ? {displayed_refs:[]} : {})}]}};
      const history: AgentMessage[] = [source, report].map((details, i) => ({
        role:"toolResult", toolName:i ? "analysis_answer" : "metric_query", toolCallId:String(i),
        content:[], details, isError:false, timestamp:i,
      }));
      const ref = comparisonHistory.preparePreviousAnswerReferences(f.request, history, answer, variant === "omitted" ? [] : [source]);
      if (["comparison","partial"].includes(variant)) {
        expect(ref).toMatchObject({observed_date:{date:day}});
        expect(ref).not.toHaveProperty("continuation_date");
      } else {
        expect(ref).not.toHaveProperty("observed_date");
      }
      if (variant.startsWith("implicit")) {
        const change = {mode:"continue", base_ref:baseline.ref, required_metrics:[{metric_code:"M1", comparisons:["yoy"]}]};
        const args = {method:"compare", metric_refs:["M1"], target_change:change};
        const result = normalizeInquiryArguments("metric_query", args, f.request, []);
        if (variant === "implicit") {
          expect(ref).toMatchObject({continuation_date:day});
          expect(result.args).toEqual({...args, target_change:{...change, mode:"update"}});
        } else {
          expect(ref).not.toHaveProperty("continuation_date");
          expect(result.args).toEqual(args);
        }
      }
      await f.call("metric_search", {keywords:["余额"]});
      if (variant === "latest") f.resolveDate.mockResolvedValue({status:"resolved", value:{preset:"latest"}});
      const result = await f.call("metric_query", {...query, ...(variant === "other-day" ? {date:"2026-07-31"} : {}),
        target_change:{mode:variant === "continue" ? "continue" : "update", base_ref:baseline.ref,
          ...(variant === "continue" ? {} : {topic:"余额明细"}),
          ...(variant === "latest" ? {selection:"latest"} : {})}});
      if (["continue", "update", "latest", "implicit"].includes(variant)) {
        const expected = variant === "latest" ? {date_selection:"latest_snapshot", anchor_date:businessDate()} :
          {date_selection:"exact", start:day, end:day};
        expect(result.details).toMatchObject({inquiry_target_snapshot:{time:expected}, inquiry_date:expected});
        expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject(expected);
      } else {
        expect(result.details).toMatchObject({code:"INQUIRY_TARGET_INVALID", validation_stage:"target_followup_time"});
        expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      }
    });
  it("跨轮最新目标与首次查询固定日互相矛盾时允许纠正目标，后续补查仍可换日期", async () => {
    const f = fixture();
    f.request.originalMessage = "同一天，各项贷款余额呢？";
    const baseline = {version: 1 as const, ref: "previous", operationId: "previous-turn", topic: "存款",
      sourceQuestion: "最近一期的各项存款余额是多少？", organizations: {codes: ["3200"], names: ["3200"]},
      time: {date_selection: "latest_snapshot", anchor_date: "2026-12-08"}};
    f.request.inquiryTargetContext = {version: 1, time_contract: 3, baseline};
    await f.call("metric_search", {keywords: ["余额"]});
    const change = {mode: "update", base_ref: baseline.ref, topic: "各项贷款余额"};
    const day = "2026-08-27";
    const latest = {status: "resolved" as const, value: {preset: "latest"}};
    const exact = {status: "resolved" as const, value: {start: day, end: day}};
    f.resolveDate.mockResolvedValueOnce(latest).mockResolvedValueOnce(exact);
    const conflict = await f.call("metric_query", {...query, target_change: {...change, time: {expression: "最近一期"}}, date: day});
    expect(conflict.details).toMatchObject({code: "INQUIRY_TARGET_INVALID", validation_stage: "target_followup_time"});
    expect(conflict.details.inquiry_target_snapshot).toBeUndefined();
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    f.resolveDate.mockResolvedValueOnce(exact);
    const corrected = await f.call("metric_query", {...query, target_change: {...change, time: {expression: day}}});
    expect(corrected.isError, JSON.stringify(corrected.content)).not.toBe(true);
    const time = {date_selection: "exact", start: day, end: day};
    expect(corrected.details).toMatchObject({inquiry_date: time, inquiry_target_snapshot: {time}});
    f.resolveDate.mockResolvedValueOnce(latest);
    const comparison = await f.call("metric_query", {...query, date: "latest"});
    expect(comparison.details).toMatchObject({inquiry_date: {date_selection: "latest_snapshot"}, inquiry_target_snapshot: {time}});
  });
  it.each([2, 3] as const)("期间契约 v%s 保持同轮继续查询的最新策略", async (time_contract) => {
    const f = fixture();
    f.resolveDate.mockResolvedValue({status: "resolved", value: {preset: "latest"}});
    f.request.inquiryTargetContext = {version: 1, time_contract};
    await f.call("metric_search", {keywords: ["余额"]});
    const first = await f.call("metric_query", {...query, target_change: {mode: "new", topic: "余额",
      organizations: {mode: "replace", scope: "named", names: ["3200"]}, time: null, selection: "latest"}});
    const target = readInquiryTargetSnapshot(first.details.inquiry_target_snapshot)!;
    const continuation = { ...query, target_change: {mode: "continue", base_ref: target.ref} };
    const sameTurn = await f.call("metric_query", continuation);
    expect(sameTurn.isError, JSON.stringify(sameTurn.content)).not.toBe(true);
    if (time_contract === 2) {
      const old = fixture();
      old.request.operationId = "restored-v2";
      old.request.inquiryTargetContext = {version: 1, time_contract, baseline: target};
      await old.call("metric_search", {keywords: ["余额"]});
      expect((await old.call("metric_query", continuation)).isError).not.toBe(true);
      expect(old.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject(target.time);
    }
  });
  it("新一轮可沿用已核对的多时点目标，无须用户重述原日期", async () => {
    const f = fixture();
    const expression = "上个月月末和上上个月月末";
    f.request.originalMessage = `请查${expression}的存款余额`;
    f.request.inquiryTargetContext = {version: 1, time_contract: 2};
    await f.call("metric_search", {keywords: ["余额"]});
    const calendar = {start: "2026-10-31", end: "2026-11-30", dates: ["2026-10-31", "2026-11-30"]};
    f.resolveDate.mockResolvedValue({status: "resolved", value: calendar, metadata: {resolution_source: "model"}});
    const result = await f.call("metric_query", {...goalQuery, target_change: {mode: "new", topic: "余额",
      organizations: {mode: "replace", scope: "named", names: ["3200"]}, time: {expression, calendar}}});
    const baseline = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)!;
    const next = fixture();
    next.request.operationId = "next-period";
    next.request.originalMessage = "沿用刚才的两个日期再查一下";
    next.request.inquiryTargetContext = {version: 1, time_contract: 2, baseline};
    await next.call("metric_search", {keywords: ["余额"]});
    const continued = await next.call("metric_query", {...goalQuery, target_change: {mode: "continue", base_ref: baseline.ref}});
    expect(continued.isError, JSON.stringify(continued.content)).not.toBe(true);
    expect(next.resolveDate).not.toHaveBeenCalled();
    expect(next.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({dates: calendar.dates});
  });
  it("显式日期的确定性解析结果优先于模型换算", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    await f.call("metric_search", { keywords: ["余额"] });
    const args = {
      ...query,
      target_change: {
        mode: "new",
        topic: "余额",
        date: "2026-07-31",
        date_calendar: { start: "2026-01-01", end: "2026-10-31" },
        organizations: { mode: "replace", scope: "named", names: ["3200"] },
      },
    };
    const tool = createInquiryQueryTools().find((item) => item.name === "metric_query")!;
    expect(() => {
      validateToolArguments(tool, { type: "toolCall", id: "date", name: tool.name, arguments: args });
    }).not.toThrow();
    const result = await f.call("metric_query", args);
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      start: "2026-07-31",
      end: "2026-07-31",
    });
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.time).toMatchObject({
      start: "2026-07-31",
      end: "2026-07-31",
    });
  });
  it.each([undefined, 2] as const)("主题批量查询转发同一日期换算并按规范期间执行：%s", async (timeContract) => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    if (timeContract) f.request.inquiryTargetContext.time_contract = timeContract;
    const entry = testLoanPlan();
    const items = testPlanMetrics;
    Object.assign(f.backend, {
      knowledgeAnalysisPlan: async () => ({ version: "a".repeat(64), entry }),
      analysisBindMetrics: vi
        .fn<BackendClient["analysisBindMetrics"]>()
        .mockResolvedValue({ items, missing_codes: [] }),
    });
    f.backend.analysisExecute.mockResolvedValue(
      evidence({ metric_descriptors: items, evidence_items: [] }),
    );
    f.backend.resolveBusinessField.mockImplementation(
      (entity, values, _options, _year, _source, calendar) =>
        Promise.resolve(
          entity === "organization"
            ? { status: "resolved", value: { codes: values, names: values } }
            : calendar
              ? { status: "resolved", value: calendar, metadata: { resolution_source: "model" } }
              : { status: "invalid", metadata: { reason: "unsupported_expression" } },
        ),
    );
    const queryTool = createInquiryQueryTools().find((tool) => tool.name === "metric_query")!;
    const topic = createTopicQueryTool(queryTool);
    const calendar = { start: "2026-01-01", end: "2026-10-31" };
    const args = {
      topic_id: entry.id, plan_version: "a".repeat(64),
      scope: "named",
      org_names: ["3200"],
      date: "今年以来",
      date_calendar: calendar,
    };
    const result = (await runTool(topic, args, f.request)) as InquiryToolTestResult;
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject(calendar);
    expect(
      readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.time,
    ).toMatchObject(calendar);
    expect(() => {
      validateToolArguments(topic, {
        type: "toolCall",
        id: "date",
        name: topic.name,
        arguments: args,
      });
    }).not.toThrow();
  });
  it.each([
    { scope: "named", orgs: ["甲行"], date: "latest", selection: "latest_snapshot" },
    { scope: "named", orgs: ["甲行"], date: "近期", selection: "latest_snapshot" },
    { scope: "named", orgs: ["甲行"], date: "2026-07-31", selection: "exact" },
    { scope: "named", orgs: ["甲行", "乙行"], date: "latest", selection: "exact" },
    { scope: "named", orgs: ["甲行", "乙行"], date: "近期", selection: "exact" },
    { scope: "all_banks", orgs: [], date: "latest", selection: "exact" },
    { scope: "named", orgs: ["甲行", "甲行全称"], date: "latest", selection: "latest_snapshot" },
    { scope: "named", orgs: ["甲行"], date: "近期", selection: "latest_common", common: true },
    { scope: "named", orgs: ["甲行"], date: "latest", selection: "exact", common: true, legacy: true },
    { scope: "named", orgs: ["甲行"], date: "latest", selection: "exact", common: true, legacy: true, noCommonDay: true },
    { scope: "named", orgs: ["甲行"], date: "2026-07-31", selection: "exact", common: true },
  ])(
    "贷款质量方案以实际机构范围选择统计日：$scope $orgs $date $selection",
    async ({ scope, orgs, date, selection, common, legacy, noCommonDay }) => {
      const f = fixture();
      const entry = testLoanPlan();
      const items = testPlanMetrics;
      Object.assign(f.backend, {
        knowledgeAnalysisPlan: async () => ({ version: "a".repeat(64), entry }),
        analysisBindMetrics: async () => ({ items, missing_codes: [] }),
      });
      f.backend.dataAvailability.mockImplementation(async (spec) => ({
        status: "succeeded",
        request: spec,
        mode: "dates",
        metric_count: spec.metric_codes?.length ?? 0,
        org_count: spec.org_codes.length,
        org_names: [],
        metric_names: [],
        groups: [
          {
            date_count: 1,
            earliest: "2026-08-27",
            latest: "2026-08-27",
            dates: noCommonDay ? [] : ["2026-08-27"],
            has_more: false,
          },
        ],
        page: 1,
        page_size: 50,
        has_more: false,
        notice: "",
      }));
      f.backend.resolveBusinessField.mockImplementation(async (entity, values) => {
        if (entity === "organization") {
          const codes = [...new Set(values.map(name => name === "甲行全称" ? "甲行" : name))];
          return { status: "resolved", value: { codes, names: codes } };
        }
        const value = values[0];
        return {
          status: "resolved",
          value:
            value === "近期" || value === "latest"
              ? { preset: "latest" }
              : { start: value, end: value },
        };
      });
      f.backend.analysisExecute.mockResolvedValue(
        evidence({ metric_descriptors: items, evidence_items: [] }),
      );
      if (!legacy) f.request.inquiryTargetContext = {version: 1, time_contract: 3};
      f.request.originalMessage = `${orgs.join("和") || "各家银行"}${date === "latest" ? "近期" : date}贷款质量`;
      if (scope === "all_banks") {
        const cohort = {
          status: "resolved",
          value: {
            codes: ["甲行", "乙行"], names: ["甲行", "乙行"],
            scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
            scope_fingerprint: "scope-token",
          },
          metadata: { cohort_source_verified: true },
        };
        Object.assign(f.backend, { resolveOrganizationScope: vi.fn().mockResolvedValue(cohort) });
      }
      const queryTool = createInquiryQueryTools().find((tool) => tool.name === "metric_query")!;
      const result = (await runTool(
        createTopicQueryTool(queryTool),
        {
          topic_id: entry.id, plan_version: "a".repeat(64),
          scope,
          ...(scope === "all_banks" ? { scope_source: "各家银行" } : {}),
          org_names: orgs,
          date,
          ...(common ? {selection: "latest_common"} : {}),
        },
        f.request,
      )) as InquiryToolTestResult;
      if (noCommonDay || common && date === "2026-07-31") {
        expect(result.details.code).toBe(noCommonDay ? "TOPIC_NO_COMMON_PERIOD" : "TOPIC_PERIOD_CONFLICT");
        expect(f.backend.analysisExecute).not.toHaveBeenCalled();
        return;
      }
      const useCommonDate = scope === "all_banks" || orgs.includes("乙行") || legacy === true;
      if (legacy && common) {
        expect(f.backend.dataAvailability.mock.calls[0]?.[0]?.metric_codes).toEqual(items.map(item => item.code));
        expect(result.details.topic_execution).toHaveProperty("date_notice", expect.stringContaining("全部指标"));
      }
      const exactDate = useCommonDate ? "2026-08-27" : date;
      expect(result.details).toMatchObject({
        kind: "analysis_evidence",
        topic_execution: {
          source: "business_knowledge",
          date_policy: common ? "latest_common" : useCommonDate ? "common_core_snapshot" : "per_metric_latest",
          selected_date: useCommonDate ? "2026-08-27" : null,
        },
      });
      expect(f.backend.dataAvailability).toHaveBeenCalledTimes(useCommonDate ? 1 : 0);
      expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        date_selection: selection,
        ...(scope === "all_banks" ? {
          organization_scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
          scope_fingerprint: "scope-token", org_codes: [],
        } : {}),
        ...(selection === "exact" ? { start: exactDate, end: exactDate } : {}),
      });
    },
  );
  it("新协议不能直接执行未声明的自由机构参数", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", query);
    expect(result.details.code).toBe("INQUIRY_TARGET_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });
  it.each([true, false])("本次取数日期生效且不改写主目标（显式声明=%s）", async (explicit) => {
    const f = await declared();
    f.resolveDate.mockResolvedValueOnce({
      status: "resolved",
      value: { start: "2026-01-01", end: "2026-01-01" },
    });
    const result = await f.call("metric_query", {
      ...goalQuery,
      date: "2026-01-01",
      ...(explicit ? { target_change: { mode: "continue", base_ref: f.baseline.ref } } : {}),
    });
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
      org_codes: ["3200"],
      start: "2026-01-01",
      end: "2026-01-01",
    });
    expect(result.details.inquiry_date).toMatchObject({ start: "2026-01-01", end: "2026-01-01" });
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.time).toMatchObject({
      start: "2026-07-31",
      end: "2026-07-31",
    });
    await f.call("metric_query", goalQuery);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });
  it("局部取数日期无法解析时保留主目标，不回退到主目标日期执行", async () => {
    const f = await declared();
    f.resolveDate.mockResolvedValueOnce({ status: "invalid" });
    const result = await f.call("metric_query", { ...goalQuery, date: "未确定期间" });
    expect(result).toMatchObject({ isError: true, details: { code: "ANALYSIS_DATE_UNRESOLVED" } });
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.time).toMatchObject({
      start: "2026-07-31",
      end: "2026-07-31",
    });
  });
  it("切换机构后只改日期，执行对象始终是最新声明机构", async () => {
    const f = await declared();
    f.request.operationId = "op-2";
    f.request.inquiryTargetContext = { version: 1, baseline: f.baseline };
    const switched = await f.call("metric_query", {
      ...goalQuery,
      target_change: {
        mode: "update",
        base_ref: f.baseline.ref,
        organizations: { mode: "replace", scope: "named", names: ["3201"] },
      },
    });
    const baseline = readInquiryTargetSnapshot(switched.details.inquiry_target_snapshot)!;
    f.request.operationId = "op-3";
    f.request.inquiryTargetContext = { version: 1, baseline };
    f.resolveDate.mockResolvedValueOnce({
      status: "resolved",
      value: { start: "2026-06-30", end: "2026-06-30" },
    });
    await f.call("metric_query", {
      ...goalQuery,
      target_change: {
        mode: "update",
        base_ref: baseline.ref,
        date: "2026-06-30",
      },
    });
    expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
      org_codes: ["3201"],
      start: "2026-06-30",
      end: "2026-06-30",
    });
  });
  it.each(["metric_query", "metric_availability"])(
    "%s在全体目标中按单行取数，之后仍继承全体目标",
    async (toolName) => {
      const f = fixture();
      f.request.inquiryTargetContext = { version: 1 };
      await f.call("metric_search", { keywords: ["余额"] });
      const first = await f.call("metric_query", {
        ...goalQuery,
        method: "ranking",
        target_change: {
          mode: "new",
          topic: "收益排名",
          date: "2026-07-31",
          organizations: { mode: "replace", scope: "all_banks" },
        },
      });
      const baseline = readInquiryTargetSnapshot(first.details.inquiry_target_snapshot)!;
      const result = await f.call(toolName, {
        ...(toolName === "metric_query" ? goalQuery : { metric_refs: ["k1"] }),
        target_change: { mode: "continue", base_ref: baseline.ref },
        scope: "named",
        org_names: ["测试分行"],
      });
      expect(result.isError).not.toBe(true);
      const actual =
        toolName === "metric_query"
          ? f.backend.analysisExecute.mock.calls.at(-1)?.[0]
          : f.backend.dataAvailability.mock.calls.at(-1)?.[0];
      expect(actual).toMatchObject({ org_codes: ["3201"] });
      expect(actual).not.toHaveProperty("organization_scope");
      if (toolName === "metric_query")
        expect(result.details.inquiry_scope).toMatchObject({ codes: ["3201"] });
      expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)).toMatchObject({
        organizations: { codes: ["3200", "3201"], scope: { kind: "authorized_cohort" } },
      });
      await f.call("metric_query", goalQuery);
      expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
        org_codes: [],
        organization_scope: { kind: "authorized_cohort" },
      });
    },
  );
  it.each(["metric_query", "metric_availability"])(
    "%s不把局部选择扩成主目标之外的机构",
    async (toolName) => {
      const f = await declared();
      const result = await f.call(toolName, {
        ...(toolName === "metric_query" ? goalQuery : { metric_refs: ["k1"] }),
        scope: "named",
        org_names: ["3209"],
      });
      expect(result).toMatchObject({
        isError: true,
        details: { code: "INQUIRY_TARGET_SCOPE_CHANGED" },
      });
      expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
      expect(f.backend.dataAvailability).not.toHaveBeenCalled();
      expect(
        readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.organizations.codes,
      ).toEqual(["3200"]);
    },
  );
  it("新目标保留同次日期解析的有效备选口径", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2023-08-28", end: "2026-08-27" },
      alternative: { label: "最近三个完整年度", start: "2023-01-01", end: "2025-12-31" },
    });
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", {
      ...goalQuery,
      target_change: {
        mode: "new",
        topic: "存款余额",
        date: "近三年",
        organizations: { mode: "replace", scope: "named", names: ["3200"] },
      },
    });
    expect(result.details.time_variants).toEqual([
      { label: "最近三个完整年度", start: "2023-01-01", end: "2025-12-31" },
    ]);
  });
  it.each([
    { label: "无效日", start: "2026-02-30", end: "2026-03-01" },
    { label: "倒序区间", start: "2026-03-01", end: "2026-02-28" },
    { label: " ", start: "2026-01-01", end: "2026-01-31" },
  ])("新目标不保留无效日期备选：$label", async (alternative) => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2023-08-28", end: "2026-08-27" },
      alternative,
    });
    f.backend.analysisExecute.mockResolvedValue(evidence({ time_variants: [alternative] }));
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", {
      ...goalQuery,
      target_change: {
        mode: "new",
        topic: "存款余额",
        date: "近三年",
        organizations: { mode: "replace", scope: "named", names: ["3200"] },
      },
    });
    expect(result.details).not.toHaveProperty("time_variants");
  });
  it("继承目标不从旧查询回执补造日期备选", async () => {
    const f = await declared();
    f.request.operationId = "op-inherit";
    f.request.inquiryTargetContext = { version: 1, baseline: f.baseline };
    f.backend.analysisExecute.mockResolvedValue(
      evidence({
        time_variants: [{ label: "旧备选", start: "2023-01-01", end: "2025-12-31" }],
      }),
    );
    const result = await f.call("metric_query", {
      ...goalQuery,
      target_change: { mode: "continue", base_ref: f.baseline.ref },
    });
    expect(result.details).not.toHaveProperty("time_variants");
  });
  it("显式时间覆盖不展示目标日期解析产生的旧备选", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    f.request.timeOverride = { start: "2023-01-01", end: "2025-12-31" };
    const alternative = { label: "最近三个完整年度", start: "2023-01-01", end: "2025-12-31" };
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2023-08-28", end: "2026-08-27" },
      alternative,
    });
    f.backend.analysisExecute.mockResolvedValue(evidence({ time_variants: [alternative] }));
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", {
      ...goalQuery,
      target_change: {
        mode: "new",
        topic: "存款余额",
        date: "近三年",
        organizations: { mode: "replace", scope: "named", names: ["3200"] },
      },
    });
    expect(result.details).not.toHaveProperty("time_variants");
  });
  it("独立补查不发布新目标，下一次主查询仍使用原目标", async () => {
    const f = await declared();
    f.resolveDate.mockResolvedValueOnce({
      status: "resolved",
      value: { start: "2026-01-01", end: "2026-01-01" },
    });
    const independent = await f.call("metric_query", {
      ...goalQuery,
      independent: true,
      scope: "named",
      org_names: ["3209"],
      date: "2026-01-01",
    });
    expect(independent.details.inquiry_target_snapshot).toBeUndefined();
    expect(independent.details).toHaveProperty("inquiry_scope_role", "reference");
    expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
      org_codes: ["3209"],
      start: "2026-01-01",
      end: "2026-01-01",
    });
    await f.call("metric_availability", {
      metric_refs: ["k1"],
      start: "2026-01-01",
      end: "2026-01-31",
    });
    expect(f.backend.dataAvailability.mock.calls.at(-1)?.[0]).toMatchObject({
      org_codes: ["3200"],
      start: "2026-01-01",
      end: "2026-01-31",
    });
    const continued = await f.call("metric_query", goalQuery);
    expect(readInquiryTargetSnapshot(continued.details.inquiry_target_snapshot)).toMatchObject({
      organizations: { codes: ["3200"] },
      time: { start: "2026-07-31", end: "2026-07-31" },
    });
  });
  it("主查询复用参考结果时更新用途，保持引用及已持久化回执不变", async () => {
    const f = await declared();
    f.resolveDate.mockResolvedValue({status: "resolved", value: {start: "2026-01-01", end: "2026-01-01"}});
    f.backend.analysisExecute.mockResolvedValue(evidence({run_ref: "analysis:reference"}));
    const independent = await f.call("metric_query", {
      ...goalQuery, independent: true, scope: "named", org_names: ["3200"], date: "2026-01-01",
    });
    const calls = f.backend.analysisExecute.mock.calls.length;
    await f.call("metric_query", {...goalQuery, date: "2026-01-01"});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(calls);
    const sources = currentTurnEvidence(f.messages);
    expect(sources).toHaveLength(2);
    expect(sources[1]?.ref).toBe("e2");
    expect(sources[1]?.evidence).not.toHaveProperty("inquiry_scope_role", "reference");
    expect(independent.details.inquiry_scope_role).toBe("reference");
    await f.call("metric_query", {
      ...goalQuery, independent: true, scope: "named", org_names: ["3200"], date: "2026-01-01",
    });
    expect(currentTurnEvidence(f.messages)[1]?.evidence).not.toHaveProperty("inquiry_scope_role", "reference");
  });
  it("查询服务失败仍交付明确声明的条件，不恢复历史日期", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    f.backend.analysisExecute.mockRejectedValueOnce(
      new BackendApiError(503, "unavailable", "MODEL_UNAVAILABLE"),
    );
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", {
      ...goalQuery,
      target_change: {
        mode: "new",
        topic: "存款余额",
        date: "2026-07-31",
        organizations: { mode: "replace", scope: "named", names: ["3201"] },
      },
    });
    expect(result.isError).toBe(true);
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)).toMatchObject({
      organizations: { codes: ["3201"] },
      time: { start: "2026-07-31" },
    });
  });
  it("独立补查不能夹带目标变更", async () => {
    const f = await declared();
    const result = await f.call("metric_query", {
      ...goalQuery,
      independent: true,
      target_change: { mode: "update", base_ref: f.baseline.ref, date: "2026-06-30" },
    });
    expect(result.details.code).toBe("INQUIRY_TARGET_INVALID");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });
  it.each([401, 403])("%s 保留原有权限终态，不能转为普通可恢复错误", async (status) => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    await f.call("metric_search", { keywords: ["余额"] });
    const failure = new BackendApiError(status, "denied", "PERMISSION_DENIED");
    f.backend.analysisExecute.mockRejectedValueOnce(failure);
    await expect(
      f.call("metric_query", {
        ...goalQuery,
        target_change: {
          mode: "new",
          topic: "存款余额",
          date: "2026-07-31",
          organizations: { mode: "replace", scope: "named", names: ["3201"] },
        },
      }),
    ).rejects.toBe(failure);
  });
  it("页面切换区间保留原目标的区间取末期方式", async () => {
    const f = await declared();
    f.request.operationId = "op-range";
    f.request.inquiryTargetContext = {
      version: 1,
      baseline: {
        ...f.baseline,
        time: { date_selection: "latest_in_range", start: "2025-01-01", end: "2025-12-31" },
      },
    };
    f.request.timeOverride = { start: "2026-01-01", end: "2026-06-30" };
    await f.call("metric_query", {
      ...goalQuery,
      date: "2026-01-01",
      target_change: { mode: "continue", base_ref: f.baseline.ref },
    });
    expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
      date_selection: "latest_in_range",
      start: "2026-01-01",
      end: "2026-06-30",
    });
  });
  it("只有日期覆盖或失败回执时不能绕过本轮核心查询去补查", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_availability", {
      metric_refs: ["k1"],
      target_change: {
        mode: "new",
        topic: "存款余额",
        date: "2026-07-31",
        organizations: { mode: "replace", scope: "named", names: ["3200"] },
      },
    });
    const result = await f.call("metric_query", {
      ...goalQuery,
      independent: true,
      scope: "named",
      org_names: ["3209"],
    });
    expect(result.details.code).toBe("INQUIRY_TARGET_INCOMPLETE");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });
  it.each(["部分机构", "其他期间"])("首笔仅查询%s时不视为主目标已查齐", async (selection) => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    f.resolveDate
      .mockResolvedValueOnce({
        status: "resolved",
        value: { start: "2026-07-31", end: "2026-07-31" },
      })
      .mockResolvedValueOnce({
        status: "resolved",
        value: { start: "2026-06-30", end: "2026-06-30" },
      });
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", {
      ...goalQuery,
      ...(selection === "部分机构"
        ? { scope: "named", org_names: ["3200"] }
        : { date: "2026-06-30" }),
      target_change: {
        mode: "new",
        topic: "存款余额",
        date: "2026-07-31",
        organizations: { mode: "replace", scope: "named", names: ["3200", "3201"] },
      },
    });
    const result = await f.call("metric_query", {
      ...query,
      independent: true,
      org_names: ["3209"],
      date: "2026-07-31",
    });
    expect(result.details.code).toBe("INQUIRY_TARGET_INCOMPLETE");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });
  it("同期间分批查询全部主目标机构后允许独立补查", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    f.backend.analysisExecute
      .mockResolvedValueOnce(evidence({ run_ref: "analysis:first" }))
      .mockResolvedValueOnce(evidence({ run_ref: "analysis:second", org_codes: ["3201"] }));
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", {
      ...query,
      target_change: {
        mode: "new",
        topic: "存款余额",
        date: "2026-07-31",
        organizations: { mode: "replace", scope: "named", names: ["3200", "3201"] },
      },
    });
    await f.call("metric_query", { ...query, org_names: ["3201"] });
    const result = await f.call("metric_query", {
      ...query,
      independent: true,
      org_names: ["3209"],
      date: "2026-07-31",
    });
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({ org_codes: ["3209"] });
  });
  it("主目标请求正常缺数也计入执行覆盖，允许独立查询参考数据", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    f.backend.analysisExecute.mockResolvedValueOnce(
      evidence({
        run_ref: "analysis:empty",
        analysis_date: null,
        actual_dates: [],
        evidence_items: [],
        rows: [],
      }),
    );
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", {
      ...goalQuery,
      target_change: {
        mode: "new",
        topic: "存款余额",
        date: "2026-07-31",
        organizations: { mode: "replace", scope: "named", names: ["3200", "3201"] },
      },
    });
    const result = await f.call("metric_query", {
      ...query,
      independent: true,
      org_names: ["3209"],
      date: "2026-07-31",
    });
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });
  it.each([
    { name: "本轮全部成功", second: {}, allowed: true },
    { name: "其中一个查询失败", second: { status: "failed" }, allowed: false },
    { name: "其中一个属于旧轮", second: { execution_turn_id: "old-operation" }, allowed: false },
    { name: "其中一个日期选择不同", second: { date_selection: "latest_in_range" }, allowed: false },
  ])("复合回执按实际查询条件累计主目标覆盖：$name", async ({ second, allowed }) => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    await f.call("metric_search", { keywords: ["余额"] });
    const declared = await f.call("metric_availability", {
      metric_refs: ["k1"],
      target_change: {
        mode: "new",
        topic: "存款余额",
        date: "2026-07-31",
        organizations: { mode: "replace", scope: "named", names: ["3200", "3201"] },
      },
    });
    const receipt = (org: string, overrides: Record<string, unknown> = {}) =>
      evidence({
        run_ref: `analysis:${org}`,
        org_codes: [org],
        execution_turn_id: f.request.operationId,
        date_selection: "exact",
        requested_start: "2026-07-31",
        requested_end: "2026-07-31",
        analysis_date: null,
        evidence_items: [],
        ...overrides,
      });
    f.messages.push({
      role: "toolResult",
      toolName: "metric_query",
      toolCallId: "batch-results",
      timestamp: 0,
      content: [],
      isError: false,
      details: {
        kind: "semantic_results",
        status: "partial",
        inquiry_target_snapshot: declared.details.inquiry_target_snapshot,
        results: [receipt("3200"), receipt("3201", second)],
      },
    });
    const result = await f.call("metric_query", {
      ...query,
      independent: true,
      org_names: ["3209"],
      date: "2026-07-31",
    });
    if (allowed) {
      expect(result.isError).not.toBe(true);
      expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
        org_codes: ["3209"],
      });
    } else {
      expect(result.details.code).toBe("INQUIRY_TARGET_INCOMPLETE");
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    }
  });
});
function acceptedTarget(overrides: Partial<InquiryAcceptedTarget> = {}): InquiryAcceptedTarget {
  return {
    targetRef: "target-one",
    source: { kind: "semantic", taskRef: "task-one" },
    sourceQuestion: "六月末测试机构收入",
    metrics: { codes: ["M2"], names: ["测试收入"] },
    organizations: { codes: ["3212"], names: ["测试机构"] },
    time: { start: "2026-06-30", end: "2026-06-30" },
    pending: [],
    ...overrides,
  };
}
function priorBatch(code: "M1" | "M2", date: string, org = "3209"): AgentMessage {
  return {
    role: "toolResult",
    toolName: "metric_query",
    toolCallId: `old-${code}`,
    content: [],
    isError: false,
    timestamp: 0,
    details: evidence({
      run_ref: `run-${code}`,
      execution_turn_id: "previous-op",
      analysis_date: date,
      org_codes: [org],
      metric_descriptors: [code === "M1" ? descriptor : secondDescriptor],
      evidence_items: [
        {
          ref: `fact-${code}`,
          type: "fact",
          metric_code: code,
          org_code: org,
          date,
          unit: "元",
          value: "100",
          display: "100元",
        },
      ],
    }),
  };
}
function mixedPrior() {
  return fixture([
    { role: "user", content: "分别看余额和收入", timestamp: 0 },
    priorBatch("M1", "2026-08-27"),
    priorBatch("M2", "2026-07-31"),
    { role: "user", content: "换到另一机构看看", timestamp: 1 },
  ]);
}
async function discoverBoth(f: ReturnType<typeof fixture>) {
  f.backend.analysisCatalog.mockResolvedValueOnce({
    items: [descriptor, secondDescriptor],
    total: 2,
    page: 1,
    page_size: 12,
  });
  await f.call("metric_search", { keywords: ["余额和收入"] });
}
describe("机构范围与正式目录的部分失败", () => {
  const date = "2026-07-31";
  const firstChange = { mode: "new", topic: "两行余额排名", time: { expression: date },
    organizations: { mode: "replace", scope: "named", names: ["甲行", "乙行"] } };
  function withMissingBank() {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1};
    f.resolveOrganizations.mockImplementation(names => Promise.resolve(names.includes("乙行")
      ? {status: "ambiguous", metadata: {partialMembers: {codes: ["A"], names: ["甲行"]},
        issues: [{rawValue: "乙行"}]}}
      : {status: "resolved", value: {codes: ["A"], names: ["甲行"]}}));
    return f;
  }

  it("单独取出已确认机构不能让整个比较排名完成", async () => {
    const f = withMissingBank();
    f.request.originalMessage = "甲行和乙行谁排名第一？";
    await discoverBoth(f);
    const result = await f.call("metric_query", {...query, date, org_names: ["甲行"],
      target_change: firstChange, method: "ranking", position: "top", top_n: 1});
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      org_codes: ["A"], plan: {steps: [{method: "observe"}]},
    });
    expect(result.details).toMatchObject({complete: false, unresolved_org_notice: expect.stringContaining("乙行") as unknown});
    const target = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)!;
    expect(inquiryTargetCoverage(f.messages, target)).toMatchObject({complete: false, missing_org_names: ["乙行"]});
  });

  it("已知全集中的机构漏传时可直接补齐范围，不把局部排名留作证据", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1};
    await discoverBoth(f);
    const args = {...query, date, method: "ranking", target_change: firstChange, org_names: ["甲行"]};
    expect((await f.call("metric_query", args)).details).toMatchObject({
      code: "INQUIRY_TARGET_SCOPE_CHANGED", resolution: {missing_org_names: ["乙行"]},
    });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query", {...args, org_names: ["甲行","乙行"]});
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan: {steps: [{method: "ranking"}]}});
  });

  it("再次追加已核实的别称后，移除已解决的机构缺口", async () => {
    const f = withMissingBank();
    await discoverBoth(f);
    const first = await f.call("metric_query", {...query, date, org_names: firstChange.organizations.names,
      target_change: firstChange});
    const baseline = readInquiryTargetSnapshot(first.details.inquiry_target_snapshot)!;
    const next = fixture();
    next.request.inquiryTargetContext = {version: 1, baseline};
    next.resolveOrganizations.mockImplementation(names => Promise.resolve({status: "resolved",
      value: {codes: names.map(name => name === "乙行" ? "B" : "A"),
        names: names.map(name => name === "乙行" ? "乙市农村商业银行" : "甲行")}}));
    await discoverBoth(next);
    const reply = await next.call("metric_query", {purpose: "查看两行", metric_refs: ["k1"], method: "ranking",
      target_change: {mode: "update", base_ref: baseline.ref,
        organizations: {mode: "add", scope: "named", names: ["乙行"]}}});
    const target = readInquiryTargetSnapshot(reply.details.inquiry_target_snapshot)!;
    expect(target.organizations.codes).toEqual(["A","B"]);
    expect(target.organizations.unresolved_names ?? []).toEqual([]);
    expect(next.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan: {steps: [{method: "ranking"}]}});
  });

  it("同轮沿用已声明范围，新一轮重验原来未决的名称", async () => {
    const f = withMissingBank();
    await discoverBoth(f);
    const started = await f.call("metric_query", {...query, date, org_names: firstChange.organizations.names,
      target_change: firstChange});
    const baseline = readInquiryTargetSnapshot(started.details.inquiry_target_snapshot)!;
    const resolveNow = (names: string[]): Promise<FieldResolution> => Promise.resolve({status: "resolved",
      value: {codes: names.map(n => n === "乙行" ? "B" : "A"), names}});
    f.resolveOrganizations.mockImplementation(resolveNow);
    const run = {purpose: "复核原比较", method: "ranking", metric_refs: ["k1"]};
    const same = await f.call("metric_query", run);
    expect(same.details).not.toHaveProperty("code", "INQUIRY_TARGET_CHANGED");
    expect(readInquiryTargetSnapshot(same.details.inquiry_target_snapshot)?.organizations.unresolved_names).toEqual(["乙行"]);
    const next = fixture();
    next.request.operationId = "op-next";
    next.request.inquiryTargetContext = {version: 1, baseline};
    next.resolveOrganizations.mockImplementation(resolveNow);
    await discoverBoth(next);
    const reply = await next.call("metric_query", {...run, target_change: {mode: "continue", base_ref: baseline.ref}});
    expect(readInquiryTargetSnapshot(reply.details.inquiry_target_snapshot)?.organizations.codes).toEqual(["A","B"]);
    expect(next.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan: {steps: [{method: "ranking"}]}});
  });

  it.each(["metric_query","metric_availability"])("%s 保留正式目录服务故障，空目录单独返回", async (name) => {
    const f = fixture();
    f.request.inquiryAdmission = {targets: [acceptedTarget()], answerReceipts: []};
    const outage = new BackendApiError(503, "目录服务暂时不可用", "SERVICE_UNAVAILABLE");
    const args = name === "metric_query" ? query : {metric_refs: ["k1"], scope: "named", org_names: ["3200"]};
    f.backend.analysisCatalog.mockRejectedValueOnce(outage);
    await expect(f.call(name, args)).rejects.toBe(outage);
    f.backend.analysisCatalog.mockResolvedValueOnce({items: []});
    expect((await f.call(name, args)).details.code).toBe("INQUIRY_TARGET_METRIC_UNAVAILABLE");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("一项目录503保留已查指标，并把服务故障与真实未匹配分开", async () => {
    const f = fixture();
    f.request.inquiryAdmission = {targets: [acceptedTarget({metrics: {codes: ["M1","M2","M3"],
      names: ["余额","收入","利润"]}})], answerReceipts: []};
    f.backend.analysisCatalog.mockImplementation(code => {
      if (code === "M2") return Promise.reject(new BackendApiError(503, "目录服务暂时不可用", "SERVICE_UNAVAILABLE"));
      return Promise.resolve({items: code === "M1" ? [descriptor] : []});
    });
    const result = await f.call("metric_query", query);
    expect(result.details).toMatchObject({complete: false, unavailable_target_metrics: ["利润（M3）"], unavailable_target_metric_codes: ["M3"],
      catalog_service_metric_codes: ["M2"], catalog_service_notice: expect.stringContaining("收入（M2）") as unknown});
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan: {steps: [{metric_refs: ["signed:M1"]}]}});
  });
});

describe("机构阈值筛选", () => {
  const balance = {metric_ref: "k1", operator: "gt", value: "300", unit: "亿元"};
  const rate = {metric_ref: "M2", operator: "lt", value: "1.8", unit: "%"};
  const include = (excerpt: string, metric_name?:string) => ({
    source: {kind:"include",excerpt,...(metric_name?{metric_name}:{})},
  });
  const threshold = {...balance,...include("余额超过300亿元")};
  const relative = {...rate,...include("低于1.8%")};
  const args = {...query, date: "2026-07-31", method: "filter", metric_refs: ["k1", "k2"], criteria: [threshold, relative]};
  const short = [{...balance,...include("余额超过300亿")}, relative];

  it.each(["filter", "ranking"] as const)("指定日缺数后不能用未请求的日期另查%s名单", async method => {
    const f = fixture();
    f.request.originalMessage = "2026年7月末测试余额超过300亿元的机构里余额最高的三家";
    f.request.inquiryTargetContext = {version: 1};
    await discoverBoth(f);
    const query = {purpose: "核验范围", method: "filter", metric_refs: ["k1"], criteria: [threshold], filter_context:["最高的三家"]};
    f.backend.analysisExecute.mockResolvedValueOnce(evidence({
      row_count: 0, actual_dates: [], evidence_items: [], data_availability: {status: "no_values"},
      tasks: [{status: "succeeded"}], query_execution: {status: "completed"},
      plan: {steps: [{method: "filter", metric_refs: ["signed:M1"], criteria: [balance]}]},
    }));
    const first = await f.call("metric_query", {...query, target_change: {mode: "new",
      topic: "测试余额", organizations: {mode: "replace", scope: "named", names: ["3200"]},
      time: {expression: "2026年7月末"}}});
    expect(first.isError).not.toBe(true);
    const date = "2026-08-27";
    const more = method === "filter" ? query : {purpose: "排名", method, metric_refs: ["k1"], top_n: 3};
    f.resolveDate.mockResolvedValue({status: "resolved", value: {start: date, end: date}});
    const wrong = await f.call("metric_query", {...more, date});
    expect(wrong.details.code).toBe("ANALYSIS_DATE_UNRESOLVED");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it("原问明确另一个统计期时保留分批筛选", async () => {
    const f = fixture();
    f.request.originalMessage = "2026年7月末和2026年8月末分别列出测试余额超过300亿元的机构";
    f.request.inquiryTargetContext = {version: 1};
    await discoverBoth(f);
    const input = {purpose: "核验范围", method: "filter", metric_refs: ["k1"], criteria: [threshold]};
    await f.call("metric_query", {...input, target_change: {mode: "new", topic: "测试余额",
      organizations: {mode: "replace", scope: "named", names: ["3200"]}, time: {expression: "2026年7月末"}}});
    f.resolveDate.mockResolvedValue({status: "resolved", value: {start: "2026-08-31", end: "2026-08-31"}});
    expect((await f.call("metric_query", {...input, date: "2026年8月末"})).isError).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it("不能忽略筛选中未绑定的排名参数并按完整名单执行", async () => {
    const f = fixture();
    f.request.originalMessage = "余额超过300亿的机构按余额由高到低取前三名";
    await discoverBoth(f);
    const result = await f.call("metric_query", {...args, criteria: [balance], metric_refs: ["k1"], top_n: 3});
    expect(result.details.code).toBe("ANALYSIS_METHOD_INVALID");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("先按正式指标取得排名，再在该名单中筛选，不把排名指标当成门槛", async () => {
    const f = fixture();
    f.request.originalMessage = "余额排名前十的机构中，收入高于200亿元的是哪些？";
    await discoverBoth(f);
    const ranked = {...args, rank_by: "k1", top_n: 10,
      criteria: [{metric_ref: "k2", operator: "gt", value: "200", unit: "亿元",
        source: {kind: "include", excerpt: "收入高于200亿元"}}]};
    expect((await f.call("metric_query", {...ranked, rank_by: "k999"})).details.code).toBe("ANALYSIS_BINDING_INVALID");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query", ranked);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan: {steps: [
      {id: "rank", method: "ranking", metric_refs: ["signed:M1"], position: "top", top_n: 10},
      {method: "filter", depends_on: ["rank"], ranking_scope_step: "rank", metric_refs: ["signed:M2"]},
    ]}});
    await f.call("metric_query", {...ranked, top_n: 5});
    expect(f.backend.analysisExecute.mock.calls[1]?.[0]).toMatchObject({plan: {steps: [
      {method: "ranking", top_n: 5}, {method: "filter", depends_on: ["rank"]},
    ]}});
  });

  it.each(["continue", "shared_metric", "unavailable", "different_rank", "update", "new"])(
    "榜内筛选续问按父回执重绑排名范围，明确更换目标时可取消：%s", async mode => {
      const shared = mode === "shared_metric";
      const subject = shared ? "测试余额" : "测试收入", metricRef = shared ? "k1" : "k2";
      const question = `测试余额后十名的机构中，${subject}高于200亿元的是哪些？`;
      const f = fixture([{role: "user", content: question, timestamp: 0}]);
      f.request.originalMessage = question;
      f.request.inquiryTargetContext = {version: 1};
      f.backend.analysisExecute.mockImplementation(payload => Promise.resolve(evidence({
        plan: payload.plan, execution_mode: "inquiry", metric_descriptors: [descriptor, secondDescriptor],
      })));
      await discoverBoth(f);
      const criterion = {metric_ref: metricRef, operator: "gt", value: "200", unit: "亿元",
        source: {kind: "include", excerpt: subject + "高于200亿元"}};
      const initial = await f.call("metric_query", {...args, metric_refs: shared ? ["k1"] : args.metric_refs,
        rank_by: "k1", position: "bottom", top_n: 10, criteria: [criterion],
        target_change: {mode: "new", topic: "在余额后十名中筛选" + subject,
          organizations: {mode: "replace", scope: "named", names: ["3200"]}, time: {expression: "2026-07-31"}}});
      const baseline = readInquiryTargetSnapshot(initial.details.inquiry_target_snapshot)!;
      const changedTopic = mode === "update" || mode === "new";
      const text = (changedTopic ? "取消余额榜单，" : "其余条件不变，") + subject + "高于250亿元的有哪些？";
      const next = fixture([...f.messages, {role:"user", content:text, timestamp:2}]);
      next.request.originalMessage = text;
      next.request.operationId = "op-next";
      next.request.inquiryTargetContext = {version: 1, baseline};
      next.backend.analysisCatalog.mockResolvedValue({items: mode === "unavailable" ? [] :
        [{...descriptor, binding_ref: "signed:M1:current"}], total: mode === "unavailable" ? 0 : 1,
        page: 1, page_size: 30});
      const result = await next.call("metric_query", {...args, metric_refs: [metricRef],
        ...(mode === "different_rank" ? {rank_by: "k2", top_n: 5} : {}),
        criteria: [{...criterion, value: "250", source: {kind: "include", excerpt: subject + "高于250亿元"}}],
        target_change: mode === "new" ? {mode: "new", topic: "只筛选收入",
          organizations: {mode: "replace", scope: "named", names: ["3200"]}, time: {expression: "2026-07-31"}} :
          {mode: changedTopic ? "update" : "continue", base_ref: baseline.ref,
            ...(changedTopic ? {topic: "只筛选收入"} : {})}});
      if (mode === "unavailable" || mode === "different_rank") {
        expect(result.isError).toBe(true);
        expect(next.backend.analysisExecute).not.toHaveBeenCalled();
      } else {
        expect(result.isError).not.toBe(true);
        const plan = next.backend.analysisExecute.mock.calls[0]![0].plan as AnalysisPlan;
        expect(plan.steps).toMatchObject(changedTopic ? [{method: "filter", metric_refs: ["signed:M2"]}] : [
          {id: "rank", method: "ranking", metric_refs: ["signed:M1:current"], position: "bottom", top_n: 10},
          {method: "filter", ranking_scope_step: "rank", metric_refs: [shared ? "signed:M1:current" : "signed:M2"]},
        ]);
      }
    },
  );

  it("普通目标绑定全部阈值并交给同一步，复用只接受相同条件", async () => {
    const f = fixture();
    f.request.originalMessage = "请按余额超过300亿且不良率低于1.8％筛选";
    f.request.inquiryTargetContext = {version: 1};
    await discoverBoth(f);
    const tool = createInquiryQueryTools().find(item => item.name === "metric_query")!;
    const citedBalance = {...balance, source: {kind: "include", excerpt: "余额超过300亿"}};
    const first = {...args, criteria: [citedBalance, relative], target_change: {mode: "new", topic: "测试筛选",
      organizations: {mode: "replace", scope: "named", names: ["3200"]}, time: {expression: "2026-07-31"}}};
    expect(() => { validateToolArguments(tool, {type: "toolCall", name: tool.name, id: "filter", arguments: first}); }).not.toThrow();
    await f.call("metric_query", first);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan: {steps: [{
      method: "filter", metric_refs: ["signed:M1", "signed:M2"], criteria: [
        {...balance, metric_ref: "signed:M1"}, {...rate, metric_ref: "signed:M2"}],
    }]}});
    await f.call("metric_query", {...args, criteria: [{...relative, metric_ref: "k2"}, {...citedBalance, metric_ref: "M1"}]});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    for (const [change, excerpt] of [[{value: "301"}, "301亿元"], [{unit: "万元"}, "300万元"],
      [{operator: "gte"}, "不低于300亿"]] as const) {
      f.request.originalMessage = "余额" + ("operator" in change ? "" : "超过") + excerpt + "且不良率低于1.8％";
      await f.call("metric_query", {...args, criteria: [{...balance, ...change,...include(("operator" in change ? "" : "超过")+excerpt)}, relative]});
    }
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(4);
  });

  it.each([[], [balance], [balance, {...rate, metric_ref: "unknown"}]])("缺少条件或条件不能绑定时不执行", async (...criteria) => {
    const f = fixture();
    await discoverBoth(f);
    const result = await f.call("metric_query", {...args, criteria});
    expect(result.isError).toBe(true);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("共用门槛逐项反馈改写和漏填，按同一连续原文修正后才执行", async () => {
    const f = fixture();
    const question = "测试收入与测试余额均超过300亿元";
    f.request.originalMessage = question;
    await discoverBoth(f);
    const query = (criteria: unknown[]) => f.call("metric_query", { ...args, criteria });
    const income = { ...balance, metric_ref: "k2" };
    const invalid = await query([
      { ...balance, ...include("测试余额超过300亿元") },
      { ...income, ...include("测试收入超过300亿元", "测试收入") },
    ]);
    expect(invalid.details).toMatchObject({
      code: "ANALYSIS_FILTER_SOURCE_REQUIRED", correction_fields: ["criteria"],
      resolution: { issues: [
        { criterion: 1, field: "source.excerpt", reason: "not_found" },
        { criterion: 1, field: "source.metric_name", reason: "missing" },
        { criterion: 2, field: "source.excerpt", reason: "not_found" },
      ] },
    });
    expect(invalid.content[0].text).toContain("同一段");
    const amount = { ...balance, ...include(question, "测试余额") };
    const missing = await query([amount, { ...income, ...include("测试收入超过300亿元", "测试收入") }]);
    expect(missing.details.resolution).toMatchObject({
      issues: [{ criterion: 2, field: "source.excerpt", reason: "not_found" }],
    });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const result = await query([amount, { ...income, ...include(question, "测试收入") }]);
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it("执行入口按正式指标核对共用门槛，重复或遗漏时不查询", async () => {
    const f = fixture();
    const question = "测试余额和测试收入都超过300亿元";
    f.request.originalMessage = question;
    await discoverBoth(f);
    const amount = {...balance,...include(question,"测试余额")};
    const income = {...balance,metric_ref:"k2",...include(question,"测试收入")};
    // 提交每一项的真实出处，分别确认筛选项缺失与重复两个入口。
    for (const criteria of [[amount], [income], [income, income]]) {
      const result = await f.call("metric_query", {...args, criteria});
      expect(result.details.code).toBe("ANALYSIS_METHOD_INVALID");
    }
    const duplicate = await f.call("metric_query", {...args, metric_refs:["k2"], criteria:[income,income]});
    expect(duplicate.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const correct = await f.call("metric_query", {...args, criteria: [amount, income]});
    expect(correct.isError).not.toBe(true);
    const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    expect(plan.steps[0]?.criteria).toEqual(["signed:M1", "signed:M2"].map(metric_ref => ({...balance, metric_ref})));
  });

  it.each([
    ["剔除所有测试余额低于300亿的机构，列出其余机构", "exclude", "lt", "gte"],
    ["排除全部测试余额低于300亿的机构", "exclude", "lt", "gte"],
    ["测试余额不能不超过300亿元", "include", "gt", "gt"],
    ["测试余额在300亿元以上（不含本数）", "include", "gt", "gt"],
    ["测试余额不低于300亿元（含）", "include", "gte", "gte"],
    ["测试余额不超过300亿元（含）", "include", "lte", "lte"],
  ] as const)("执行入口只对排除集合取补，缺少完整摘录可定向修正：%s", async (question, kind, operator, expected) => {
    const f = fixture();
    await discoverBoth(f);
    f.request.originalMessage = question;
    const run = (excerpt?: string) => f.call("metric_query", {...args, metric_refs: ["k1"],
      criteria: [{...balance, operator, ...(excerpt ? {source:{kind,excerpt}} : {})}]});
    expect((await run()).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect((await run(question.includes("300亿的") ? "300亿" : "300亿元")).details.code)
      .toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect((await run(question)).isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan: {steps: [{criteria: [
      {...balance, operator: expected, metric_ref: "signed:M1"},
    ]}]}});
  });

  it("普通查询凭本次正式指标核对同量纲金额，不强求目的复述原句", async () => {
    const f = fixture();
    f.request.originalMessage = "请列出测试余额>5亿元的机构；也列出测试收入>3亿元的机构";
    await discoverBoth(f);
    const run = (values: string[], operator = "gt") => f.call("metric_query", {
      ...query, date: "2026-07-31", purpose: "核对本机构名单", method: "filter", metric_refs: ["k1","k2"], filter_groups: [[1],[2]],
      criteria: values.map((value,index) => ({metric_ref: "k" + (index + 1), operator, value, unit:"亿元",
        ...(index===0 ? include("测试余额>5亿元","测试余额") : include("测试收入>3亿元","测试收入"))})),
    });
    expect((await run(["5","3"])).isError).not.toBe(true);
    expect((await run(["3","5"])).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect((await run(["5","3"],"lt")).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["请分别统计测试余额超过300亿元和测试收入低于1.8%的机构数", true],
    ["哪些机构同时满足测试余额超过300亿元、测试收入低于1.8%？", false],
    ["测试余额超过300亿元且测试收入低于1.8%的有哪些？", false],
  ])("同一对条件按原问分开或共同筛选：%s", async (question, separate) => {
    const f = fixture();
    f.request.originalMessage = question;
    await discoverBoth(f);
    for (const [ref, criterion] of [["k1", threshold], ["k2", relative]] as const) {
      const one = await f.call("metric_query", {...args, metric_refs: [ref], criteria: [criterion]});
      expect(one.isError).toBe(true);
    }
    const both = await f.call("metric_query", {...args, ...(separate ? {filter_groups:[[1],[2]]} : {})});
    expect(both.isError).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    const a = {...balance, metric_ref: "signed:M1"}, b = {...rate, metric_ref: "signed:M2"};
    const steps = separate ? [
      {id: "s1", method: "filter", metric_refs: [a.metric_ref], criteria: [a], answers:["q1"]},
      {id: "s2", method: "filter", metric_refs: [b.metric_ref], criteria: [b], answers:["q2"]},
    ] : [{id: "s1", method: "filter", metric_refs: [a.metric_ref, b.metric_ref], criteria: [a,b]}];
    expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({plan: {steps}});
    await f.call("metric_query", {...args, criteria: [relative, threshold], ...(separate ? {filter_groups:[[2],[1]]} : {})});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it("同机构同日同数值的交集与独立名单分别复用自身回执", async () => {
    const f = fixture();
    await discoverBoth(f);
    for (const [index, question] of ["测试余额超过300亿元且测试收入低于1.8%", "分别统计测试余额超过300亿元和测试收入低于1.8%的机构数"].entries()) {
      f.request.originalMessage = question;
      await f.call("metric_query", {...args, ...(index ? {filter_groups:[[1],[2]]} : {})});
      await f.call("metric_query", {...args, ...(index ? {filter_groups:[[1],[2]]} : {})});
    }
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
    const plans = f.backend.analysisExecute.mock.calls.map(call => call[0].plan as AnalysisPlan);
    expect(plans.map(plan => plan.steps.length)).toEqual([1,2]);
  });

  it("九项独立筛选在单计划中分别执行，共用原问题以符合后端子问题上限", async () => {
    const f = fixture();
    const metrics = [..."甲乙丙丁戊己庚辛壬"].map((item, index) => ({
      ...descriptor, name: item + "余额", code: `M${index + 1}`, binding_ref: `signed:M${index + 1}`,
    }));
    f.request.originalMessage = "分别统计" + metrics.map(m => m.name + "超过300亿元").join("、") + "的机构数";
    f.backend.analysisCatalog.mockResolvedValueOnce({items:metrics, total:9, page:1, page_size:12});
    await f.call("metric_search", {keywords:["余额"], page_size:12});
    const result = await f.call("metric_query", {filter_groups:metrics.map((_,i) => [i+1]), ...args, metric_refs:metrics.map(m => m.code),
      criteria:metrics.map(m => ({...balance,metric_ref:m.code,...include(m.name+"超过300亿元",m.name)}))});
    expect(result.isError).not.toBe(true);
    const plan = f.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    expect(plan.requirements).toEqual([{id:"q1",question:f.request.originalMessage}]);
    expect(plan.steps).toHaveLength(9);
    expect(plan.steps.map(step => [step.answers, step.metric_refs, step.criteria])).toEqual(metrics.map(m => [
      ["q1"], [m.binding_ref], [{...balance,metric_ref:m.binding_ref}],
    ]));
  });

  it("从目标快照找到已签发的独立筛选步骤，续问改值时仍返回独立名单", async () => {
    const q = "分别统计测试余额超过300亿元和测试收入低于1.8%的机构数";
    const f = fixture([{role:"user",content:q,timestamp:0}]);
    f.request.inquiryTargetContext = {version: 1};
    f.request.originalMessage = q;
    f.backend.analysisExecute.mockImplementation(payload => Promise.resolve(evidence({
      plan: payload.plan, execution_mode: "inquiry", metric_descriptors: [descriptor, secondDescriptor],
    })));
    await discoverBoth(f);
    const initial = await f.call("metric_query", {...args,filter_groups:[[1],[2]],target_change: {mode:"new", topic:"筛选机构",
      organizations:{mode:"replace",scope:"named",names:["3200"]},time:{expression:"2026-07-31"}}});
    const baseline = readInquiryTargetSnapshot(initial.details.inquiry_target_snapshot)!;
    const text = "把测试收入的上限改成2%";
    const next = fixture([...f.messages,{role:"user",content:text,timestamp:2}]);
    next.request.originalMessage = text;
    next.request.operationId = "op-next";
    next.request.inquiryTargetContext = {version:1,baseline};
    const result = await next.call("metric_query",{...args, criteria:[balance,{...rate,value:"2",...include(text)}],
      target_change:{mode:"continue",base_ref:baseline.ref}});
    expect(result.isError).not.toBe(true);
    const plan = next.backend.analysisExecute.mock.calls[0]?.[0].plan as AnalysisPlan;
    expect(plan.steps.map(step => step.criteria)).toEqual([
      [{...balance,metric_ref:"signed:M1"}],[{...rate,metric_ref:"signed:M2",value:"2"}],
    ]);
  });

  it("已接纳的子目标以自身原文为准，同一阈值还出现在其他子问时仍可独立查询", async () => {
    const f = fixture();
    const sourceQuestion = "测试余额超过300亿元的机构有几家？";
    f.request.originalMessage = sourceQuestion + "再问哪些机构同时满足测试余额超过300亿元、测试收入低于1.8%？";
    f.request.inquiryAdmission = {targets: [acceptedTarget({sourceQuestion,
      metrics: {codes: ["M1"], names: ["测试余额"]},
      organizations: {codes: ["3200"], names: ["3200"]},
      time: {start: "2026-07-31", end: "2026-07-31"},
    })], answerReceipts: []};
    const result = await f.call("metric_query", {...args, target_ref: "target-one", metric_refs: ["M1"],
      criteria: [{...threshold, metric_ref: "M1"}]});
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan: {steps: [{
      metric_refs: ["signed:M1"], criteria: [{...balance, metric_ref: "signed:M1"}],
    }]}});
  });

  it.each([
    "测试余额超过300亿且不良率低于1.8%的机构有几家？",
    "测试余额超过300亿元，不良率上限为1.8%，哪些机构同时达标？",
  ])("即使尚未搜索第二项指标，单条件也不能执行整组筛选：%s", async (question) => {
    const f = fixture();
    f.request.originalMessage = question;
    await f.call("metric_search", {keywords: ["测试余额"]});
    const partial = await f.call("metric_query", {...args, metric_refs: ["k1"], criteria: [{...balance,...include(question)}]});
    expect(partial.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    f.backend.analysisCatalog.mockResolvedValueOnce({
      items: [{...secondDescriptor, name: "不良贷款率", aliases: ["不良率"], unit: "%"}],
      total: 1, page: 1, page_size: 12,
    });
    await f.call("metric_search", {keywords: ["不良率"]});
    const complete = await f.call("metric_query", {...args, criteria: [
      {...balance,...include(question)}, {...rate, ...include(question), operator: question.includes("上限") ? "lte" : "lt"},
    ]});
    expect(complete.isError).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["测试余额上限为≤300亿元", "gte", "lte"],
    ["测试余额下限≥300亿元", "lte", "gte"],
  ])("明确的上下限不可倒置：%s", async (question, wrong, correct) => {
    const f = fixture();
    f.request.originalMessage = question;
    await f.call("metric_search", {keywords: ["测试余额"]});
    const run = (operator: string) => f.call("metric_query", {
      ...args, metric_refs: ["k1"], criteria: [{...balance, operator,...include(question)}],
    });
    expect((await run(wrong)).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect((await run(correct)).isError).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["对公贷款低于100亿元", {...balance,value:"100",operator:"lt"}],
    ["对公贷款超过300亿元", {...balance,value:"300.0"}],
    ["对公贷款低于100亿元", balance],
  ] as const)("不同指标不能由同一指标重复占位：%s", async (excerpt, other) => {
    const f = fixture();
    f.request.originalMessage = "测试余额超过300亿元且"+excerpt;
    await f.call("metric_search", {keywords: ["测试余额"]});
    const criteria = [{...balance,...include("测试余额超过300亿元","测试余额")},
      {...other,...include(excerpt,"对公贷款")}];
    const result = await f.call("metric_query", {...args, metric_refs: ["k1"], criteria});
    expect(result.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("已签发的多指标筛选即使缩窄 metric_refs 也需提供全部门槛",async()=>{
    const f=fixture();
    const sourceQuestion="测试余额和测试收入均≥300亿元";
    f.request.originalMessage=sourceQuestion;
    await discoverBoth(f);
    f.backend.analysisCatalog.mockResolvedValue({items:[descriptor,secondDescriptor],total:2});
    f.request.inquiryAdmission={targets:[acceptedTarget({sourceQuestion,
      metrics:{codes:["M1","M2"],names:["测试余额","测试收入"]},
      organizations:{codes:["3200"],names:["3200"]},time:{start:"2026-07-31",end:"2026-07-31"},
    })],answerReceipts:[]};
    const first={...balance,operator:"gte",metric_ref:"M1",...include(sourceQuestion,"测试余额")};
    const second={...first,metric_ref:"M2",...include(sourceQuestion,"测试收入")};
    const input={...args,target_ref:"target-one",metric_refs:["M1"]};
    const incomplete=await f.call("metric_query",{...input,criteria:[first]});
    expect(incomplete.details.code).toBe("ANALYSIS_METHOD_INVALID");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect((await f.call("metric_query",{...input,criteria:[first,second]})).isError).not.toBe(true);
  });

  it("同量纲条件不可借整句互换阈值或把共享量拆成一取一舍",async()=>{
    const f=fixture();
    await discoverBoth(f);
    const q="测试余额≥1亿元，测试收入≤3亿元";
    const common="测试余额和测试收入均≥1亿元";
    const first={...balance,value:"1",operator:"gte",...include(q,"测试余额")};
    const second={...balance,metric_ref:"k2",value:"3",operator:"lte",...include(q,"测试收入")};
    const keep={...first,...include(common,"测试余额")};
    const drop={...first,metric_ref:"k2",source:{kind:"exclude",excerpt:"测试收入均≥1亿元",metric_name:"测试收入"}};
    const run=(text:string,criteria:unknown[])=>{
      f.request.originalMessage=text;
      return f.call("metric_query",{...args,criteria});
    };
    const swapped=[{...first,value:"3",operator:"lte"},{...second,value:"1",operator:"gte"}];
    for (const pair of [swapped,[...swapped].reverse()]) expect((await run(q,pair)).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    for (const pair of [[keep,drop],[drop,keep]]) expect((await run(common,pair)).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    const withDisplay = q + "，测试余额与测试收入都列出";
    const borrowed = [
      { ...first, operator: "lte", value: "3", ...include("≤3亿元，测试余额", "测试余额") },
      { ...second, operator: "gte", value: "1", ...include("≥1亿元，测试收入", "测试收入") },
    ];
    const duplicated = [
      first, second,
      { ...first, operator: "lte", value: "3" },
      { ...second, operator: "gte", value: "1" },
    ];
    expect((await run(withDisplay, borrowed)).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect((await run(q, duplicated)).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect((await run(q,[{...first,...include("测试余额≥1亿元","测试余额")},
      {...second,...include("测试收入≤3亿元","测试收入")}])).isError).not.toBe(true);
  });

  it("数学关系中的数量在左时应反向绑定，不能遗漏另一端或拆成独立名单",async()=>{
    const f=fixture();
    const q="1亿元<测试余额≤3亿元";
    f.request.originalMessage=q;
    await discoverBoth(f);
    const lower={...balance,value:"1",...include(q)};
    const upper={...balance,value:"3",operator:"lte",...include(q)};
    const run=(criteria:unknown[],filter_groups?:number[][])=>f.call("metric_query",{...args,
      metric_refs:["k1"],criteria,...(filter_groups?{filter_groups}:{})});
    for(const operator of ["lt","lte","gte"])
      expect((await run([{...lower,operator},upper])).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect((await run([lower])).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect((await run([lower,upper],[[1],[2]])).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect((await run([lower,upper])).isError).not.toBe(true);
  });

  it("逐组按精确原值和单位校验上下界可同时满足",async()=>{
    const f=fixture();
    await discoverBoth(f);
    const run=(text:string,operator:string,value:string,independent=false)=>{
      f.request.originalMessage=text;
      return f.call("metric_query",{...args,metric_refs:["k1"],criteria:[
        {...balance,value:"1",operator,...include(text)},
        {...balance,value,unit:"元",operator:"lte",...include(text)},
      ],...(independent?{filter_groups:[[1],[2]]}:{})});
    };
    expect((await run("测试余额>1亿元且≤100000000元","gt","100000000")).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect((await run("测试余额≥1亿元且≤99999999.999999999999元","gte","99999999.999999999999")).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    expect((await run("测试余额≥1亿元且≤100000000元","gte","100000000")).isError).not.toBe(true);
    expect((await run("测试余额>1亿元和≤100000000元的机构分别有哪些","gt","100000000",true)).isError).not.toBe(true);
  });

  it("同一指标的上下界一起生效，独立子问的门槛不加入这组条件", async () => {
    const f = fixture();
    f.request.originalMessage = "测试余额超过300亿元且低于500亿元的有哪些？另外，列出测试收入超过800万元的机构。";
    await discoverBoth(f);
    f.request.inquiryAdmission = {targets: [acceptedTarget({
      sourceQuestion:"测试余额超过300亿元且低于500亿元的有哪些？", metrics:{codes:["M1"],names:["测试余额"]},
      organizations:{codes:["3200"],names:["3200"]},time:{start:"2026-07-31",end:"2026-07-31"},
    })],answerReceipts:[]};
    const criteria = [balance, {...balance, value: "500", operator: "lt"}];
    const run = await f.call("metric_query", {...args, target_ref:"target-one", metric_refs: ["k1"], criteria:[threshold,{...criteria[1],...include("低于500亿元")}]});
    expect(run.isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan: {steps: [{
      metric_refs: ["signed:M1"], criteria: criteria.map(c => ({...c, metric_ref: "signed:M1"})),
    }]}});
  });

  it.each([
    ["测试余额超过300亿元，且只列前3家", true],
    ["测试余额超过300亿元且列出3家作为例子", true],
    ["测试余额超过300亿元且客户数至少3户", false],
    ["测试余额超过300亿元且客户数至少5万户", false],
  ])("区分数量条件与展示数量：%s", async (question, allowed) => {
    const f = fixture();
    f.request.originalMessage = question;
    await f.call("metric_search", {keywords: ["测试余额"]});
    const result = await f.call("metric_query", {...args, metric_refs: ["k1"], criteria: [threshold],
      ...(allowed ? {filter_context:[question.slice("测试余额超过300亿元".length)]} : {})});
    expect(result.isError === true).toBe(!allowed);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it("返回三家机构的要求不能被计划转成另一个指标的取数门槛", async () => {
    const f = fixture();
    f.request.originalMessage = "测试余额超过300亿元，且列出3家作为例子";
    await discoverBoth(f);
    const result = await f.call("metric_query", {...args, criteria: [threshold, {...rate, value: "3", unit: "家", ...include("列出3家作为例子")}], filter_context:["列出3家作为例子"]});
    expect(result.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("原问一亿元允许等价的精确元值并拒绝缩放错误", async () => {
    const f = fixture();
    f.request.originalMessage = "2026年7月31日净利润超过1亿元的机构有多少家？";
    await discoverBoth(f);
    const run = (value: string, unit: string) => f.call("metric_query", {...args, metric_refs: ["k1"], criteria: [{...balance, value, unit,...include(f.request.originalMessage)}]});
    expect((await run("100000000", "元")).isError).not.toBe(true);
    expect((await run("100000", "元")).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect((await run("1", "万元")).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    f.request.originalMessage = "余额超过9007199254740993.00001万元";
    expect((await run("90071992547409930000.1", "元")).isError).not.toBe(true);
    expect((await run("90071992547409930000.2", "元")).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
  });

  it("已接纳目标的部分指标失效时仅普通观测可部分交付，不能用剩余指标筛选", async () => {
    const f = fixture();
    f.request.originalMessage = "余额超过300亿且收入低于1.8%的机构";
    f.request.inquiryAdmission = {targets: [acceptedTarget({metrics: {
      codes: ["M1", "M2"], names: ["测试余额", "测试收入"],
    }})], answerReceipts: []};
    f.backend.analysisCatalog.mockImplementation(code => Promise.resolve({
      items: code === "M1" ? [descriptor] : [], total: code === "M1" ? 1 : 0, page: 1, page_size: 12,
    }));
    const observed = await f.call("metric_query", {...query, metric_refs: ["M1"]});
    expect(observed.details).toMatchObject({status: "succeeded", complete: false, unavailable_target_metrics: ["测试收入（M2）"]});
    const available = await f.call("metric_availability", {metric_refs:["M1"], scope:"named", org_names:["3200"]});
    expect(available.details).toMatchObject({status:"succeeded",complete:false,unavailable_target_metrics:["测试收入（M2）"],
      request:{metric_codes:["M1"]}});
    expect(JSON.parse(available.content[0].text)).toMatchObject({complete:false,unavailable_target_metrics:["测试收入（M2）"]});
    const filtered = await f.call("metric_query", {...args, metric_refs: ["M1"], criteria: [{...balance, metric_ref: "M1"}]});
    expect(filtered.details).toMatchObject({status: "error", code: "INQUIRY_TARGET_METRIC_UNAVAILABLE",
      resolution: {target_ref: "target-one", missing_metric_codes: ["M2"]}});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    f.backend.analysisCatalog.mockImplementation(code => Promise.resolve({
      items: [code === "M1" ? descriptor : secondDescriptor], total: 1, page: 1, page_size: 12,
    }));
    f.backend.analysisExecute.mockResolvedValueOnce(evidence({
      run_ref: "recovered", metric_descriptors: [descriptor, secondDescriptor], complete: true,
    }));
    await f.call("metric_query", {...query, metric_refs: ["M1", "M2"]});
    const sources = currentTurnEvidence(f.messages);
    const repaired = sources.find(item => (item.evidence as {run_ref?: string}).run_ref === "recovered")!;
    expect(repaired).toBeDefined();
    const original = sources.filter(source => source !== repaired);
    expect(inquirySourceGaps(original).join("")).toContain("M2");
    expect(inquirySourceGaps(sources)).toEqual([]);
    const confirmed = repaired.evidence as InquiryEvidence;
    for (const different of [
      {inquiry_scope: {...confirmed.inquiry_scope!, codes: ["other"]}},
      {inquiry_date: {date_selection: "latest_snapshot", anchor_date: "2026-06-30"}},
      {complete: false, tasks: []},
    ]) {
      const other = {...repaired, evidence: {...confirmed, ...different}};
      expect(inquirySourceGaps([...original, other]).join("")).toContain("M2");
    }
  });

  it.each([false, true])("有未解析机构时，筛选不能将已确认子集的命中数当成全范围（显式选子集=%s）", async (subset) => {
    const f = fixture();
    f.request.originalMessage = "这两家机构中，余额超过300亿的有几家？";
    f.request.inquiryTargetContext = {version: 1};
    const names = ["3200", "待确认机构"];
    f.resolveOrganizations.mockImplementation(values => Promise.resolve(values.includes("待确认机构")
      ? {status: "ambiguous", metadata: {partialMembers: {codes: ["3200"], names: ["3200"]},
        issues: [{rawValue: "待确认机构"}]}}
      : {status: "resolved", value: {codes: values, names: values}}));
    await discoverBoth(f);
    const initial = await f.call("metric_query", {...query, org_names: names, date: "2026-07-31",
      target_change: {mode: "new", topic: "门槛筛选", organizations: {mode: "replace", scope: "named", names},
        time: {expression: "2026-07-31"}}});
    expect(initial.details.complete).toBe(false);
    expect(initial.details.unresolved_org_notice).toMatch(/待确认机构/);
    const result = await f.call("metric_query", {...query, org_names: subset ? ["3200"] : names,
      date: "2026-07-31", method: "filter", criteria: [balance]});
    expect(result.details).toMatchObject({status: "error", code: "ANALYSIS_SCOPE_UNRESOLVED",
      resolution: {unresolved_names: ["待确认机构"]}});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it("阈值不能来自模型目的或日期中的数字", async () => {
    const f = fixture();
    f.request.originalMessage = "7月31日存款超5亿且不良率低于2%的机构";
    await discoverBoth(f);
    const result = await f.call("metric_query", {...args, purpose: "查300亿元和1.8%"});
    expect(result.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query", {...args, criteria: [{...balance, value: "5.0",...include("存款超5亿")}, {...rate, value: "2",...include("不良率低于2%")}]});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    f.request.originalMessage = "存款超过五亿元且不良率低于百分之二";
    const chinese = await f.call("metric_query", {...args, criteria: [{...balance, value: "5",...include("存款超过五亿元")}, {...rate, value: "2.0",...include("不良率低于百分之二")}]});
    expect(chinese.isError).not.toBe(true);
    f.request.originalMessage = "贷款客户超过5万户、比值低于2%";
    const count = await f.call("metric_query", {...args, criteria: [{...balance, value: "5", unit: "万元",...include("贷款客户超过5万户")}, {...rate, value: "2",...include("低于2%")}]});
    expect(count.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
  });

  it.each(["其他条件不变", "测试余额超过300亿"])("追问改门槛时归位错层期间，取消筛选后按原机构和日期排名（沿用摘录：%s）", async excerpt => {
    const question = "测试余额超过300亿且不良率低于1.8%";
    const f = fixture([{role: "user", content: question, timestamp: 0}]);
    f.request.originalMessage = question;
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    f.backend.analysisExecute.mockImplementation(payload => Promise.resolve(evidence({
      plan: payload.plan, execution_mode: "inquiry", metric_descriptors: [descriptor, secondDescriptor],
    })));
    await discoverBoth(f);
    const names = ["3200", "3201", "3202"];
    const time = {expression: "七月底", calendar: {start: "2026-07-31", end: "2026-07-31", dates: ["2026-07-31"]}};
    const initial = await f.call("metric_query", {...args, criteria:short, org_names: names, target_change: {
      mode: "new", topic: "原筛选", organizations: {mode: "replace", scope: "named", names}, time,
    }});
    const baseline = readInquiryTargetSnapshot(initial.details.inquiry_target_snapshot);
    if (!baseline) throw new Error("首次筛选未生成目标");
    const edit = "不良率上限放宽到2%，其他条件不变";
    const second = fixture([...f.messages, {role: "user", content: edit, timestamp: 1}]);
    Object.assign(second.request, {operationId: "second", originalMessage: edit,
      inquiryTargetContext: {version: 1, time_contract: 3, baseline}});
    const update = {mode: "update", base_ref: baseline.ref, topic: "修改上限"};
    const input = {method: "filter", purpose: "修改门槛", metric_refs: ["M2", "M1"], time, target_change: update,
      criteria: [{...rate, value: "2", source: {kind: "include", excerpt: "不良率上限放宽到2%"}},
        {...balance, source: {kind: "inherit", excerpt, metric_name:"测试余额"}}]};
    const tool = createInquiryQueryTools().find(candidate => candidate.name === "metric_query");
    if (!tool) throw new Error("未注册查询工具");
    const normalized = normalizeInquiryArguments(tool.name, input, second.request, []);
    expect(normalized.args).not.toHaveProperty("time");
    expect(normalized.args.target_change).toEqual({...update, time});
    validateToolArguments(tool, {type: "toolCall", name: tool.name, id: "edit", arguments: normalized.args});
    const edited = await second.call(tool.name, normalized.args);
    expect(second.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      org_codes: names, start: "2026-07-31", end: "2026-07-31",
      plan: {steps: [{method: "filter", criteria: [
        {...balance, metric_ref: "signed:M1"}, {...rate, value: "2", metric_ref: "signed:M2"},
      ]}]},
    });
    const changed = readInquiryTargetSnapshot(edited.details.inquiry_target_snapshot);
    if (!changed) throw new Error("更新未生成目标");
    const cancel = "取消全部条件，原三家按余额排名";
    const third = fixture([...second.messages, {role: "user", content: cancel, timestamp: 2}]);
    Object.assign(third.request, {operationId: "third", originalMessage: cancel,
      inquiryTargetContext: {version: 1, time_contract: 3, baseline: changed}});
    await third.call(tool.name, {method: "ranking", purpose: cancel, metric_refs: ["M1"],
      target_change: {mode: "update", topic: "余额排名", base_ref: changed.ref}});
    const payload = third.backend.analysisExecute.mock.calls[0]?.[0];
    expect(payload).toMatchObject({org_codes: names, start: "2026-07-31", end: "2026-07-31",
      plan: {steps: [{method: "ranking", metric_refs: ["signed:M1"]}]}});
    expect(payload).not.toHaveProperty("plan.steps.0.criteria");
    for (const conflict of [{date: "六月底"}, {target_change: {...update, time: {expression: "六月底"}}},
      {target_change: {mode: "continue", base_ref: baseline.ref}}, {independent: true}]) {
      const invalid = {...input, ...conflict};
      expect(normalizeInquiryArguments(tool.name, invalid, second.request, []).args).toEqual(invalid);
    }
  });

  it("同一目标续问可继承已授权筛选条件，不能跨新主题或用旧上限覆盖本轮修改", async () => {
    const f = fixture([{role: "user", content: "余额超过300亿且不良率低于1.8%", timestamp: 0}]);
    f.request.originalMessage = "余额超过300亿且不良率低于1.8%";
    f.request.inquiryTargetContext = {version: 1};
    f.backend.analysisExecute.mockImplementation((payload) => Promise.resolve(evidence({plan: payload.plan, execution_mode: "inquiry", metric_descriptors: [descriptor, secondDescriptor]})));
    await discoverBoth(f);
    const initial = await f.call("metric_query", {...args, criteria:short, target_change: {mode: "new", topic: "门槛筛选",
      organizations: {mode: "replace", scope: "named", names: ["3200"]}, time: {expression: "2026-07-31"}}});
    const baseline = readInquiryTargetSnapshot(initial.details.inquiry_target_snapshot)!;
    expect(sourceConditions(initial.details)?.reference.methods).toMatchObject([{
      method: "filter", criteria: [{metric_code: "M1", operator: "gt", value: "300", unit: "亿元"},
        {metric_code: "M2", operator: "lt", value: "1.8", unit: "%"}],
    }]);
    const next = fixture([...f.messages, {role: "user", content: "把不良率上限改成2%呢？", timestamp: 2}]);
    next.request.originalMessage = "把不良率上限改成2%呢？";
    next.request.operationId = "op-next";
    next.request.inquiryTargetContext = {version: 1, baseline};
    const followup = {...args, target_change: {mode: "continue", base_ref: baseline.ref}};
    expect((await next.call("metric_query", followup)).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    const dropped = await next.call("metric_query", {...followup, metric_refs: ["k2"], criteria: [{...rate, value: "2",...include("上限改成2%")}]});
    expect(dropped.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    const inverted = await next.call("metric_query", {...followup, criteria: [balance, {...rate, value: "2", operator: "gt",...include("上限改成2%")}]});
    expect(inverted.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    await next.call("metric_query", {...followup, criteria: [balance, {...rate, value: "2",...include("上限改成2%")}]});
    expect(next.backend.analysisExecute).toHaveBeenCalledTimes(1);
    const remove = fixture([...f.messages, {role: "user", content: "取消余额门槛，其他不变", timestamp: 2}]);
    remove.request.originalMessage = "取消余额门槛，其他不变";
    remove.request.operationId = "op-remove";
    remove.request.inquiryTargetContext = {version: 1, baseline};
    const reduced = await remove.call("metric_query", {...args, metric_refs: ["k2"], criteria: [rate],
      target_change: {mode: "update", base_ref: baseline.ref, topic: "仅筛选不良率"}});
    expect(reduced.isError).not.toBe(true);
    expect(remove.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan: {steps: [{
      method: "filter", metric_refs: ["signed:M2"], criteria: [{...rate, metric_ref: "signed:M2"}]}]}});
    const fresh = fixture([...f.messages, {role: "user", content: "不良率低于2%", timestamp: 2}]);
    fresh.request.originalMessage = "不良率低于2%";
    fresh.request.operationId = "op-fresh";
    fresh.request.inquiryTargetContext = {version: 1, baseline};
    const result = await fresh.call("metric_query", {...args, criteria: [balance, {...rate, value: "2"}],
      target_change: {mode: "new", topic: "新筛选", organizations: {mode: "replace", scope: "named", names: ["3200"]}, time: {expression: "2026-07-31"}}});
    expect(result.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(fresh.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it.each([false, true])("主目标仍有未解析机构时，显式选择已确认子集只能交付观测（已有局部观测=%s）", async seen => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1};
    const names = ["3200", "3201", "待确认机构"];
    f.resolveOrganizations.mockImplementation(values => Promise.resolve(values.includes("待确认机构")
      ? {status: "ambiguous", metadata: {partialMembers: {codes: ["3200", "3201"], names: ["甲", "乙"]},
        issues: [{rawValue: "待确认机构"}]}} : {status: "resolved", value: {codes: values, names: values}}));
    await discoverBoth(f);
    const command = {...query, org_names: ["3200", "3201"], target_change: {mode: "new", topic: "余额排名",
      organizations: {mode: "replace", scope: "named", names}, time: {expression: "2026-07-31"}}};
    if (seen) {
      const observation = await f.call("metric_query", {...command, method: "observe"});
      expect(observation.details).toMatchObject({status: "succeeded", complete: false,
        unresolved_org_notice: expect.stringContaining("待确认机构")});
    }
    const result = await f.call("metric_query", {...command, method: "ranking", ...(seen ? {target_change: undefined} : {})});
    expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({plan: {steps: [{method: "observe"}]}});
    expect(result.details.unresolved_org_notice).toContain("待确认机构");
  });

  it("日期和机构改变时继承父目标阈值；从旧值改到新值时不能引用旧数字", async () => {
    const question = "测试余额高于300亿元、测试收入高于200亿元";
    const first = fixture([{role: "user", content: question, timestamp: 0}]);
    first.request.originalMessage = question;
    first.request.inquiryTargetContext = {version: 1};
    first.backend.analysisExecute.mockImplementation(payload => Promise.resolve(evidence({
      plan: payload.plan, execution_mode: "inquiry", metric_descriptors: [descriptor, secondDescriptor],
    })));
    await discoverBoth(first);
    const income = {...balance, metric_ref: "M2", value: "200"};
    const initial = await first.call("metric_query", {...args, criteria: [
      {...balance, source: {kind:"include", excerpt:"测试余额高于300亿元",metric_name:"测试余额"}},
      {...income, source: {kind:"include", excerpt:"测试收入高于200亿元",metric_name:"测试收入"}},
    ],
      target_change: {mode: "new", topic: "金额筛选", organizations: {mode: "replace", scope: "named", names: ["3200"]},
        time: {expression: "2026-07-31"}}});
    const baseline = readInquiryTargetSnapshot(initial.details.inquiry_target_snapshot)!;
    function followup(text: string) {
      const next = fixture([...first.messages, {role: "user", content: text, timestamp: 2}]);
      next.request.originalMessage = text;
      next.request.operationId = "op-next";
      next.request.inquiryTargetContext = {version: 1, baseline};
      return next;
    }
    const move = followup("沿用这两个条件，改看测试分行六月末");
    move.resolveDate.mockResolvedValue({status: "resolved", value: {start:"2026-06-30", end:"2026-06-30"}});
    await move.call("metric_query", {...args, date: undefined, org_names: undefined, scope: undefined, criteria: [balance, income], filter_context:["沿用这两个条件"],
      target_change: {mode: "update", base_ref: baseline.ref, time: {expression: "六月末"},
        organizations: {mode: "replace", scope: "named", names: ["测试分行"]}}});
    expect(move.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({org_codes: ["3201"], start: "2026-06-30",
      plan: {steps: [{criteria: [expect.objectContaining({value:"300"}),expect.objectContaining({value:"200"})]}]}});
    const background = followup("余额和收入均沿用原门槛，作为背景的行业平均规模是350亿元。");
    const retained = (item: typeof balance) => ({...item,source:{kind:"inherit",excerpt:"余额和收入均沿用原门槛"}});
    await background.call("metric_query",{...args,target_change:{mode:"continue",base_ref:baseline.ref},
      criteria:[retained(balance),retained(income)],filter_context:["行业平均规模是350亿元"]});
    expect(background.backend.analysisExecute).toHaveBeenCalledTimes(1);
    const repeated = followup("测试余额高于300亿元、测试收入高于200亿元，改看六月末");
    repeated.resolveDate.mockResolvedValue({status:"resolved", value:{start:"2026-06-30", end:"2026-06-30"}});
    await repeated.call("metric_query", {...args, date:undefined, target_change:{mode:"update",base_ref:baseline.ref,
      time:{expression:"六月末"}}, criteria:[
      {...balance, source:{kind:"include", excerpt:"测试余额高于300亿元",metric_name:"测试余额"}},
      {...income, source:{kind:"include", excerpt:"测试收入高于200亿元",metric_name:"测试收入"}},
    ]});
    expect(repeated.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({start:"2026-06-30",
      plan:{steps:[{criteria:[{...balance,metric_ref:"signed:M1"},{...income,metric_ref:"signed:M2"}]}]}});
    const edit = followup("把余额门槛从300亿元改为350亿元，收入门槛沿用");
    const inherited = {...args, target_change: {mode:"continue", base_ref:baseline.ref}};
    const cited = (value: string) => ({...balance, value,...include("把余额门槛从300亿元改为350亿元")});
    expect((await edit.call("metric_query",{...inherited, filter_context:["从300亿元"], criteria:[cited("300"),income]})).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(edit.backend.analysisExecute).not.toHaveBeenCalled();
    await edit.call("metric_query",{...inherited, filter_context:["从300亿元"], criteria:[cited("350"),income]});
    expect(edit.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[{criteria:[
      {...balance, metric_ref:"signed:M1", value:"350"}, {...income, metric_ref:"signed:M2"},
    ]}]}});
  });

  it.each(["code","alias","wrong_role","unbound","different","other"] as const)(
    "按已发布变化筛选时直接核对带角色的指标，不补造第二层比较 %s", async variant => {
      const question = "七月底，余额同比减少的机构有多少家？";
      const f = fixture([{role:"user",content:question,timestamp:0}]);
      f.request.originalMessage = question;
      f.request.inquiryTargetContext = {version:1};
      f.backend.analysisCatalog.mockResolvedValue({items:[
        {...descriptor, value_basis:"较同期", comparison_period:"yoy",
          ...(variant==="unbound" ? {} : {base_metric_code:"base"})},
        secondDescriptor,
      ],total:2});
      await f.call("metric_search", {keywords:["余额"]});
      const ref = variant==="alias" ? "k1" : variant==="different" ? "M2" : "M1";
      const target_change = {mode:"new", topic:"余额减少", organizations:{mode:"replace", scope:"all_banks"},
        time:{expression:"七月底"},required_metrics:[
          {metric_code:"M1", comparison_role:variant==="wrong_role" ? "rate":"difference"},
        ]};
      const input = {purpose:"筛选方向", method:variant==="other" ? "observe":"filter", metric_refs:[ref],
        target_change,...(variant==="other" ? {} : {criteria:[{metric_ref:ref, operator:"lt", value:"0",
          unit:"元", source:{kind:"negative_change",excerpt:"余额同比减少"}}]})};
      const outcome = await f.call("metric_query", input);
      if (variant!=="code" && variant!=="alias") {
        expect(outcome.isError).toBe(true);
        expect(f.backend.analysisExecute).not.toHaveBeenCalled();
        return;
      }
      expect(outcome.isError, JSON.stringify(outcome.content)).not.toBe(true);
      expect(outcome.details).toHaveProperty("inquiry_target_snapshot.required_metrics",[{metric_code:"M1"}]);
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[
        {method:"filter", criteria:[{metric_ref:"signed:M1",operator:"lt",value:"0",basis:"sign"}]},
      ]}});
    });

  it("将共有方向误填成数字门槛时，一次指出各项需要核对的来源类型，不执行或擅自改条件", async () => {
    const question = "各家余额和费用同比都下降的有几家";
    const f = fixture([{role: "user", content: question, timestamp: 0}]);
    f.request.originalMessage = question;
    f.request.inquiryTargetContext = {version: 1};
    f.backend.analysisCatalog.mockResolvedValue({items: [descriptor, secondDescriptor].map(item =>
      ({...item, value_basis: "较同期"})), total: 2});
    await f.call("metric_search", {keywords:["余额", "费用"]});
    const criteria = ["M1", "M2"].map(metric_ref => ({metric_ref, operator:"lt", value:"0", unit:"元",
      source:{kind:"include", excerpt:"余额和费用同比都下降"}}));
    const input = {purpose:"条件交集", method:"filter", filter_output:"count", metric_refs:["M1","M2"]};
    const rejected = await f.call("metric_query", {...input, criteria, target_change:{
      mode:"new", topic:"方向", organizations:{mode:"replace", scope:"all_banks"}, time:{expression:"七月底"},
    }});
    expect(rejected.details).toMatchObject({code:"ANALYSIS_FILTER_SOURCE_REQUIRED"});
    expect(rejected.content[0].text).toContain("negative_change");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const counted = await f.call("metric_query", {...input, criteria:criteria.map(c => ({
      ...c, source:{...c.source,kind:"negative_change"},
    }))});
    expect(counted.details.inquiry_filter_output).toBe("count");
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      plan: {steps:[{method:"filter", criteria:[
        {metric_ref:"signed:M1", operator:"lt", value:"0", basis:"sign"},
        {metric_ref:"signed:M2", operator:"lt", value:"0", basis:"sign"},
      ]}]},
    });
  });

  it("多项方向筛选只纠正不连续的摘录，复用原目标、日期和授权范围", async () => {
    const question = "七月底，筛出余额同比减少、费用则同比增加的机构";
    const f = fixture([{role: "user", content: question, timestamp: 0}]);
    f.request.originalMessage = question;
    f.request.inquiryTargetContext = {version: 1};
    f.backend.analysisCatalog.mockResolvedValue({items: [descriptor, secondDescriptor].map(item =>
      ({...item, value_basis: "较同期"})), total: 2});
    await f.call("metric_search", {keywords: ["余额", "费用"]});
    const decrease = {metric_ref:"M1", operator:"lt", value:"0", unit:"元",
      source:{kind:"negative_change", excerpt:"余额同比减少"}};
    const increase = {metric_ref:"M2", operator:"gt", value:"0", unit:"元",
      source:{kind:"positive_change", excerpt:"费用同比增加"}};
    const input = {purpose: "筛选方向", method: "filter", metric_refs: ["M1", "M2"]};
    const rejected = await f.call("metric_query", {...input, criteria: [decrease, increase], target_change: {
      mode:"new", topic:"比较方向", organizations:{mode:"replace", scope:"all_banks"}, time:{expression:"七月底"},
    }});
    expect(rejected.details).toMatchObject({code: "ANALYSIS_FILTER_SOURCE_REQUIRED", correction_fields: ["criteria"],
      resolution: {criterion: 2, field: "source.excerpt"}});
    expect(rejected.content[0].text).toContain("连续");
    const corrected = {...increase, source: {...increase.source, excerpt:"同比增加"}};
    for (const invalid of [{...corrected, operator:"lt"}, {...corrected, value:"1"},
      {...increase, source:{kind:"positive_change", excerpt:"环比增加"}}]) {
      const result = await f.call("metric_query", {...input, criteria:[decrease, invalid]});
      expect(result.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    }
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query", {...input, criteria: [decrease, corrected]});
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      start: "2026-07-31", end: "2026-07-31", organization_scope: {kind: "authorized_cohort"},
      scope_fingerprint: "scope-token", plan: {steps: [{method: "filter", criteria:[
        {metric_ref:"signed:M1", operator:"lt", value:"0", unit:"原值", basis:"sign"},
        {metric_ref:"signed:M2", operator:"gt", value:"0", unit:"原值", basis:"sign"},
      ]}]},
    });
  });

  it("正式同比差额的下降按零边界执行，普通金额指标不能借此编造阈值", async () => {
    const f = fixture();
    f.request.originalMessage = "净利润超过1亿元，但同比减少了的机构有哪些？";
    f.backend.analysisCatalog.mockResolvedValueOnce({items:[descriptor,{...secondDescriptor,value_basis:"较同期"}],total:2});
    await f.call("metric_search",{keywords:["净利润"]});
    const sign = {operator:"lt",value:"0",unit:"元",source:{kind:"negative_change",excerpt:"同比减少了"}};
    const run = (ref: string, first: string, change = sign) => f.call("metric_query", {...args,
      criteria:[{...balance, metric_ref:first,value:"1",...include("净利润超过1亿元")},{...change,metric_ref:ref}]});
    expect((await run("k1","k2")).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect((await run("k2","k1",{...sign,value:"10"})).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect((await run("k2","k1",{...sign,source:{...sign.source,excerpt:"同比上升"}})).details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    await run("k2","k1");
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({plan:{steps:[{criteria:[
      {...balance,value:"1",metric_ref:"signed:M1"},{metric_ref:"signed:M2",operator:"lt",value:"0",unit:"原值",basis:"sign"},
    ]}]}});
  });

  it.each([
    ["原值比值", {comparison_role: "rate"}, {value_policy: "source_raw_v1", source_value_encoding: "ratio"}, true],
    ["原值百分数", {comparison_role: "rate"}, {value_policy: "source_raw_v1", source_value_encoding: "percent"}, true],
    ["旧目录百分比", {comparison_role: "rate"}, {value_encoding: "ratio", unit: "%"}, true],
    ["比例编码未知", {comparison_role: "rate"}, {value_policy: "source_raw_v1", value_encoding: "ratio"}, false],
    ["普通比例", {}, {value_policy: "source_raw_v1", source_value_encoding: "ratio"}, false],
    ["普通余额", {}, {value_policy: "source_raw_v1"}, false],
  ] as const)("变化方向只接受正式比较指标和可确认的增幅编码：%s", async (_, hint, metadata, accepted) => {
    const f = fixture();
    f.request.originalMessage = "截至2026年8月27日，同比正增长的机构有哪些？";
    f.resolveDate.mockResolvedValue({status: "resolved", value: {start: "2026-08-27", end: "2026-08-27"}});
    f.backend.analysisCatalog.mockResolvedValueOnce({items: [{...descriptor, ...metadata, analysis_hint: hint}], total: 1});
    await f.call("metric_search", {keywords: ["同比"]});
    const criterion = {metric_ref: "k1", operator: "gt", value: "0", unit: "%"};
    const result = await f.call("metric_query", {...args, date: "2026-08-27", metric_refs: ["k1"],
      criteria: [{...criterion, source: {kind: "positive_change", excerpt: "同比正增长"}}]});
    if (accepted) {
      expect(result.details.code).toBeUndefined();
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        start: "2026-08-27", end: "2026-08-27",
        plan: {steps: [{method: "filter", criteria: [{...criterion, metric_ref: "signed:M1", basis: "sign", unit: "原值"}]}]},
      });
    } else {
      expect(result.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    }
  });

  it("截取另一完整数字的尾部不能充当独立数量依据", async () => {
    const f = fixture();
    f.request.originalMessage = "余额高于11亿元";
    await discoverBoth(f);
    const result = await f.call("metric_query", {...args, metric_refs: ["k1"], criteria: [{
      ...balance, value: "1", source: {kind: "include", excerpt: "1亿元"},
    }]});
    expect(result.details.code).toBe("ANALYSIS_FILTER_SOURCE_REQUIRED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("共用单位的区间可以核对两个端点", async () => {
    const f=fixture();
    f.request.originalMessage="余额在100至200亿元之间";
    await discoverBoth(f);
    const interval = (value: string,operator: string) => ({...balance,value,operator,source:{kind:"include",excerpt:"100至200亿元"}});
    await f.call("metric_query",{...args,metric_refs:["k1"],criteria:[interval("100","gte"),interval("200","lte")]});
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it("沿用区间的上下限不能重复使用同一条父条件", () => {
    const lower = {metric_ref: "M", operator: "gte", value: "100", unit: "万元"} as const;
    const upper = {...lower, operator: "lte", value: "200"} as const;
    const text = "条件沿用，换成六月末";
    const source = {kind: "inherit", excerpt: "条件沿用"} as const;
    const previous = [lower, upper];
    const inherited = {...lower, source};
    for (const second of [{...lower, value: "1000000", unit: "元", source}, lower]) {
      expect(planFilterCriteria([inherited, second], text, [previous], true, new Map())).toBeUndefined();
    }
    expect(planFilterCriteria([{...upper, source}, inherited], text, [previous], true, new Map())).toEqual([[upper,lower]]);
  });

  it("其他查询方法不能忽略已提交的阈值", async () => {
    const f = fixture();
    await discoverBoth(f);
    const result = await f.call("metric_query", {...args, method: "observe"});
    expect(result.isError).toBe(true);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });
});

function legacyQuery(extra: Record<string, unknown> = {}): AgentMessage {
  const receipt = {
    status: "succeeded",
    task_id: "legacy-task",
    result_id: "legacy-result",
    version: 1,
    query_evidence: {
      logical_dsl: { metrics: ["M1"], orgs: ["3212"], time: { preset: "latest" } },
      query_dates: { complete: true, actual_dates: ["2026-06-30"], uniform_date: "2026-06-30" },
    },
    ...extra,
  };
  return {
    role: "toolResult",
    toolName: "metric_query_structured",
    toolCallId: "legacy",
    isError: false,
    timestamp: 0,
    content: [{ type: "text", text: JSON.stringify(receipt) }],
    details: {
      kind: "metric_query_structured",
      status: "succeeded",
      task_id: "legacy-task",
      result_id: "legacy-result",
    },
  };
}

describe("inquiry direct query tools", () => {
  function largeTarget(count: number) {
    const f = fixture();
    const codes = Array.from(
      { length: count },
      (_, index) => `M${String(index + 1).padStart(3, "0")}`,
    );
    f.request.inquiryAdmission = {
      targets: [acceptedTarget({ metrics: { codes, names: codes }, operation: { kind: "value" } })],
      answerReceipts: [],
    };
    f.backend.analysisCatalog.mockImplementation((code) =>
      Promise.resolve({ items: [{ ...descriptor, code, binding_ref: `signed:${code}` }] }),
    );
    f.backend.analysisExecute.mockImplementation((payload, key) => {
      const plan = payload.plan as { steps: Array<{ metric_refs: string[] }> };
      if (
        plan.steps.some((step) => step.metric_refs.length > 12) ||
        new Set(plan.steps.flatMap((step) => step.metric_refs)).size > 32
      )
        return Promise.reject(new BackendApiError(422, "超过后端单批上限", "INVALID_PLAN"));
      return Promise.resolve(
        evidence({
          tasks: [{task_id: "task-" + key, result_id: "result-" + key, status: "succeeded"}],
          run_ref: `analysis:${key}`,
          plan,
          metric_descriptors: plan.steps.flatMap((step) =>
            step.metric_refs.map((ref) => ({
              ...descriptor,
              code: ref.slice(7),
              binding_ref: ref,
            })),
          ),
        }),
      );
    });
    return { ...f, codes };
  }

  async function ordinaryBatch(count: number) {
    const f = largeTarget(count);
    delete f.request.inquiryAdmission;
    const search = createInquiryQueryTools().find((item) => item.name === "metric_search")!;
    for (let offset = 0; offset < f.codes.length; offset += 8) {
      const searchInput = { keywords: f.codes.slice(offset, offset + 8) };
      validateToolArguments(search, {
        type: "toolCall", name: search.name, id: `search-${offset}`, arguments: searchInput,
      });
      await f.call("metric_search", searchInput);
    }
    const input = {
      ...query,
      date: "2026-07-31",
      metric_refs: f.codes.map((_, index) => `k${index + 1}`),
    };
    const tool = createInquiryQueryTools().find((item) => item.name === "metric_query")!;
    const invoke = () => {
      validateToolArguments(tool, {
        type: "toolCall",
        name: tool.name,
        id: "batch",
        arguments: input,
      });
      return f.call("metric_query", input);
    };
    return { ...f, input, invoke };
  }

  it.each([9, 33])("普通%d指标通过原生schema后按单步12/单批32完整取数", async (count) => {
    const f = await ordinaryBatch(count);
    const result = await f.invoke();
    expect(result.isError).not.toBe(true);
    const plans = f.backend.analysisExecute.mock.calls.map(
      ([payload]) => payload.plan as { steps: Array<{ metric_refs: string[] }> },
    );
    expect(plans).toHaveLength(Math.ceil(count / 32));
    expect(plans.flatMap((plan) => plan.steps).every((step) => step.metric_refs.length <= 12)).toBe(
      true,
    );
    expect(plans.flatMap((plan) => plan.steps.flatMap((step) => step.metric_refs)).sort()).toEqual(
      f.codes.map((code) => `signed:${code}`).sort(),
    );
    if (count > 32)
      expect(result.details.query_progress).toMatchObject({
        requested_metric_codes: f.codes,
        completed_metric_codes: f.codes,
        pending_metric_codes: [],
      });
  });

  it("重复多批查询说明仅复用已有引用，不签发新的证据别名", async () => {
    const f = await ordinaryBatch(33);
    await f.invoke();
    const repeated = await f.invoke();
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
    expect(repeated.details).toMatchObject({
      reused: true,
      no_new_evidence: true,
      evidence_refs: ["e1", "e2"],
    });
    const denied = (): never => { throw new Error("HISTORY_SCOPE_UNAVAILABLE"); };
    const sources = historySources([repeated.details], denied);
    expect(sources.tasks.size).toBe(2);
    expect(sources.organizationScopes).toEqual([["3200"], ["3200"]]);
    expect(businessEvidences(repeated.details)).toEqual([]);
    expect(repeated.details).toMatchObject({results: [
      {kind: "inquiry_query_reuse", evidence_ref: "e1"},
      {kind: "inquiry_query_reuse", evidence_ref: "e2"},
    ]});
    expect(() => historySources([{...repeated.details, results: []}], denied)).toThrow("HISTORY_SCOPE_UNAVAILABLE");
    expect(() => historySources([{...repeated.details, results: [{kind: "inquiry_query_reuse"}]}], denied))
      .toThrow("HISTORY_SCOPE_UNAVAILABLE");
    expect(JSON.parse(repeated.content[0].text)).toMatchObject({
      reused: true,
      no_new_evidence: true,
      evidence_refs: ["e1", "e2"],
    });
    expect(currentTurnEvidence(f.messages)).toHaveLength(2);
  });
  it("普通101指标在原生schema边界拒绝，不进入查询执行器", async () => {
    const f = await ordinaryBatch(101);
    expect(() => f.invoke()).toThrow();
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });
  it("普通多批查询部分失败时准确列出已完成指标，恢复只补失败批次", async () => {
    const f = await ordinaryBatch(33);
    const execute = f.backend.analysisExecute.getMockImplementation()!;
    f.backend.analysisExecute
      .mockImplementationOnce(execute)
      .mockRejectedValueOnce(new BackendApiError(503, "unavailable", "SERVICE_UNAVAILABLE"));
    const partial = await f.invoke();
    expect(partial.details).toMatchObject({
      status: "partial",
      query_progress: {
        completed_metric_codes: f.codes.slice(0, 32),
        pending_metric_codes: f.codes.slice(32),
      },
    });
    const resumed = await f.invoke();
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(3);
    expect(resumed.details).toMatchObject({
      status: "succeeded",
      query_progress: { completed_metric_codes: f.codes, pending_metric_codes: [] },
    });
  });

  it.each([13, 100])(
    "已确认%d指标在既有单步12/单批32边界内完整执行，不允许模型缩减",
    async (count) => {
      const f = largeTarget(count);
      const result = await f.call("metric_query", {
        ...query,
        metric_refs: ["forged"],
        method: "structure",
        relation_id: "forged",
      });
      expect(f.backend.analysisExecute).toHaveBeenCalledTimes(Math.ceil(count / 32));
      const plans = f.backend.analysisExecute.mock.calls.map(
        ([payload]) => payload.plan as { steps: Array<{ method: string; metric_refs: string[] }> },
      );
      expect(
        plans
          .flatMap((plan) => plan.steps)
          .every((step) => step.method === "observe" && step.metric_refs.length <= 12),
      ).toBe(true);
      expect(
        plans.flatMap((plan) => plan.steps.flatMap((step) => step.metric_refs)).sort(),
      ).toEqual(f.codes.map((code) => `signed:${code}`).sort());
      expect(businessEvidences(result.details)).toHaveLength(Math.ceil(count / 32));
      expect(
        new Set(
          businessEvidences(result.details).map((item) => (item as { run_ref?: string }).run_ref),
        ).size,
      ).toBe(Math.ceil(count / 32));
      expect(result.details.status).toBe("succeeded");
      if (count === 100) {
        const body = JSON.parse(result.content[0].text) as {
          results: Array<{ run_ref: string; evidence_ref: string }>;
          query_progress: unknown;
        };
        expect(body.results.map((item) => item.evidence_ref)).toEqual(["e1", "e2", "e3", "e4"]);
        const projected = projectInquiryMessages(f.messages).at(-1)!;
        expect(projected.role).toBe("toolResult");
        if (projected.role === "toolResult")
          expect(
            JSON.parse(
              projected.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join(""),
            ),
          ).toMatchObject(body);
        f.backend.analysisEvidence.mockImplementation((runRef) =>
          Promise.resolve(evidence({ run_ref: runRef })),
        );
        for (const item of [body.results[0]!, body.results[3]!]) {
          expect((await f.call("analysis_read", { run_ref: item.run_ref })).details.kind).toBe(
            "inquiry_query_reuse",
          );
        }
      }
      await f.call("metric_query", {
        ...query,
        independent: true,
        metric_refs: ["k1"],
        date: "2026-06-30",
      });
      expect(f.backend.analysisExecute).toHaveBeenCalledTimes(Math.ceil(count / 32) + 1);
    },
  );

  it("纯点击使用冻结来源问题满足计划与计算上下文非空契约", async () => {
    const f = largeTarget(1);
    f.request.originalMessage = "";
    await f.call("metric_query", query);
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      plan: { requirements: [{ question: "六月末测试机构收入" }] },
      calculation_context: { user_question: "六月末测试机构收入" },
    });
    expect(f.request.originalMessage).toBe("");
  });

  it("仍保留旧目标100指标上限，超限先拒绝而不批量访问目录", async () => {
    const f = largeTarget(101);
    expect((await f.call("metric_query", query)).details.code).toBe("INQUIRY_TARGET_METRIC_LIMIT");
    expect(f.backend.analysisCatalog).not.toHaveBeenCalled();
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("100指标目录重绑定最多同时发出8个读取请求", async () => {
    const f = largeTarget(100);
    const catalog = f.backend.analysisCatalog.getMockImplementation()!;
    let active = 0,
      maximum = 0;
    f.backend.analysisCatalog.mockImplementation(async (...args) => {
      active++;
      maximum = Math.max(maximum, active);
      try {
        return await catalog(...args);
      } finally {
        active--;
      }
    });
    await f.call("metric_query", query);
    expect(maximum).toBeLessThanOrEqual(8);
    expect(f.backend.analysisCatalog).toHaveBeenCalledTimes(100);
  });

  it.each([401, 403, "abort"] as const)("多批期间%s保持原鉴权或取消出口", async (reason) => {
    const f = largeTarget(100),
      controller = new AbortController();
    const execute = f.backend.analysisExecute.getMockImplementation()!;
    const failure =
      reason === "abort"
        ? new DOMException("已取消", "AbortError")
        : new BackendApiError(reason, "内部权限信息");
    let calls = 0;
    f.backend.analysisExecute.mockImplementation((...args) => {
      if (++calls !== 2) return execute(...args);
      if (reason === "abort") controller.abort();
      return Promise.reject(failure);
    });
    await expect(
      runTool(
        createInquiryQueryTools().find((tool) => tool.name === "metric_query")!,
        query,
        f.request,
        withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
      ),
    ).rejects.toBe(failure);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it("多批未知异常保留已有证据及受控诊断，不公开内部错误文本", async () => {
    const f = largeTarget(100),
      execute = f.backend.analysisExecute.getMockImplementation()!;
    let calls = 0;
    f.backend.analysisExecute.mockImplementation((...args) =>
      ++calls === 2 ? Promise.reject(new TypeError("内部请求 secret-org")) : execute(...args),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await f.call("metric_query", query);
      expect(result.details.status).toBe("partial");
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0]![0])).toContain("TypeError");
      expect(JSON.stringify([result, log.mock.calls])).not.toContain("secret-org");
    } finally {
      log.mockRestore();
    }
  });

  it("多批部分失败保留成功证据，恢复只补未完成批次且目标完成前禁止独立补查", async () => {
    const f = largeTarget(100);
    const execute = f.backend.analysisExecute.getMockImplementation()!;
    let attempts = 0;
    f.backend.analysisExecute.mockImplementation((...args) =>
      ++attempts === 2
        ? Promise.reject(new BackendApiError(503, "暂时不可用", "TEMPORARY_FAILURE"))
        : execute(...args),
    );
    const partial = await f.call("metric_query", query);
    expect(partial.details.status).toBe("partial");
    expect(partial.isError).not.toBe(true);
    const receipts = businessEvidences(partial.details);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(4);
    expect(receipts.filter(item => item.status === "succeeded")).toHaveLength(3);
    expect(receipts.filter(item => item.status === "failed")).toMatchObject([{
      requested_metric_codes: f.codes.slice(32, 64),
    }]);
    expect(partial.details.query_progress).toMatchObject({
      completed_metric_codes: [...f.codes.slice(0, 32), ...f.codes.slice(64)],
      pending_metric_codes: f.codes.slice(32, 64),
    });
    expect((await f.call("metric_query", { ...query, independent: true })).details.code).toBe(
      "INQUIRY_TARGET_INCOMPLETE",
    );
    const failedKey = f.backend.analysisExecute.mock.calls[1]![1];
    const resumed = largeTarget(100);
    resumed.messages.push(...f.messages);
    const complete = await resumed.call("metric_query", query);
    expect(complete.details.status).toBe("succeeded");
    expect(resumed.backend.analysisExecute).toHaveBeenCalledTimes(1);
    expect(resumed.backend.analysisExecute.mock.calls[0]![1]).toBe(failedKey);
    expect(
      currentTurnEvidence(resumed.messages).filter((item) => item.evidence.status === "succeeded"),
    ).toHaveLength(4);
    await resumed.call("metric_query", query);
    expect(resumed.backend.analysisExecute).toHaveBeenCalledTimes(1);
    await resumed.call("metric_query", { ...query, independent: true, date: "2026-06-30" });
    expect(resumed.backend.analysisExecute).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ kind: "value" } as const, { method: "observe" }],
    [
      { kind: "ranking", position: "bottom", top_n: 5 } as const,
      { method: "ranking", position: "bottom", top_n: 5 },
    ],
    [{ kind: "rank_position" } as const, { method: "ranking", position: "top", top_n: 2 }],
  ])("旧已确认操作%s覆盖模型方法和排名参数", async (operation, expected) => {
    const f = largeTarget(1);
    f.request.inquiryAdmission!.targets[0]!.operation = operation;
    if (operation.kind === "rank_position") {
      f.request.inquiryAdmission!.targets[0]!.comparisonOrganizations = {
        codes: ["3212", "3213"],
        names: ["甲", "乙"],
      };
    }
    await f.call("metric_query", {
      ...query,
      method: "structure",
      relation_id: "forged",
      comparisons: ["yoy"],
      position: "top",
      top_n: 1,
    });
    const plan = f.backend.analysisExecute.mock.calls[0]![0].plan as {
      steps: Record<string, unknown>[];
    };
    expect(plan.steps[0]).toMatchObject(expected);
    expect(plan.steps[0]).not.toHaveProperty("relation_id");
    expect(plan.steps[0]).not.toHaveProperty("comparisons");
  });

  it("未绑定旧操作的大型结构分析不能拆开完整关系", async () => {
    const f = largeTarget(13);
    delete f.request.inquiryAdmission!.targets[0]!.operation;
    const result = await f.call("metric_query", {
      ...query,
      method: "structure",
      relation_id: "relation",
    });
    expect(result.details.code).toBe("ANALYSIS_METHOD_BATCH_UNSUPPORTED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("单个已接纳目标优先于模型改写，正式指标重新取得当前绑定并保存真实执行条件", async () => {
    const f = fixture();
    await discoverBoth(f);
    f.request.inquiryAdmission = { targets: [acceptedTarget()], answerReceipts: [] };
    f.backend.analysisCatalog.mockResolvedValue({
      items: [{ ...secondDescriptor, binding_ref: "signed:M2:fresh" }],
      total: 1,
      page: 1,
      page_size: 12,
    });
    const result = await f.call("metric_query", { ...query, date: "latest" });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      org_codes: ["3212"],
      date_selection: "exact",
      start: "2026-06-30",
      end: "2026-06-30",
      plan: { steps: [{ metric_refs: ["signed:M2:fresh"] }] },
    });
    expect(result.details.inquiry_target).toMatchObject({
      target_ref: "target-one",
      source: { kind: "semantic", taskRef: "task-one" },
      metric_codes: ["M2"],
      metric_refs: ["signed:M2:fresh"],
      organizations: { codes: ["3212"] },
      time: { date_selection: "exact", start: "2026-06-30", end: "2026-06-30" },
    });
    expect(f.resolveDate).not.toHaveBeenCalled();
  });

  it("点击时间覆盖优先于已接纳目标旧时间，同时保留旧区间选择", async () => {
    const f = fixture();
    await discoverBoth(f);
    f.request.inquiryAdmission = {
      targets: [
        acceptedTarget({
          metrics: { codes: ["M1"], names: ["测试余额"] },
          time: { start: "2024-01-01", end: "2026-08-31", record_selection: "all_in_range" },
        }),
      ],
      answerReceipts: [],
    };
    f.request.timeOverride = { start: "2023-01-01", end: "2025-12-31" };
    await f.call("metric_query", { ...query, date: "latest" });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      date_selection: "all_in_range",
      start: "2023-01-01",
      end: "2025-12-31",
    });
  });

  it("宿主明确时间覆盖可补齐目标待定期间，但不能补齐其他未决字段", async () => {
    const f = fixture();
    await discoverBoth(f);
    const target = acceptedTarget({
      metrics: { codes: ["M1"], names: ["测试余额"] },
      pending: [{ field: "time", reason: "unresolved" }],
    });
    f.request.inquiryAdmission = { targets: [target], answerReceipts: [] };
    f.request.timeOverride = { start: "2026-05-31", end: "2026-05-31" };
    await f.call("metric_query", query);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      start: "2026-05-31",
      end: "2026-05-31",
    });
    target.pending.push({ field: "metrics", reason: "declined" });
    expect((await f.call("metric_query", query)).details.code).toBe("INQUIRY_TARGET_UNRESOLVED");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it.each(["metrics", "organizations", "comparison_organizations", "time"] as const)(
    "已接纳目标的%s被拒绝或未决时不按模型值执行",
    async (field) => {
      const f = fixture();
      await discoverBoth(f);
      f.request.inquiryAdmission = {
        targets: [acceptedTarget({ pending: [{ field, reason: "declined" }] })],
        answerReceipts: [],
      };
      const result = await f.call("metric_query", { ...query, date: "latest" });
      expect(result).toMatchObject({
        isError: true,
        details: { code: "INQUIRY_TARGET_UNRESOLVED" },
      });
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    },
  );

  it("多目标必须明确target_ref且不能把目录中其他指标用于已选目标", async () => {
    const f = fixture();
    await discoverBoth(f);
    f.request.inquiryAdmission = {
      targets: [
        acceptedTarget(),
        acceptedTarget({
          targetRef: "target-two",
          metrics: { codes: ["M1"], names: ["测试余额"] },
        }),
      ],
      answerReceipts: [],
    };
    expect((await f.call("metric_query", query)).details.code).toBe("INQUIRY_TARGET_REQUIRED");
    expect((await f.call("metric_query", { ...query, target_ref: "forged" })).details.code).toBe(
      "INQUIRY_TARGET_INVALID",
    );
    f.backend.analysisCatalog.mockResolvedValue({
      items: [descriptor],
      total: 1,
      page: 1,
      page_size: 12,
    });
    expect(
      (await f.call("metric_query", { ...query, target_ref: "target-one" })).details.code,
    ).toBe("INQUIRY_TARGET_METRIC_UNAVAILABLE");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query", { ...query, target_ref: "target-two" });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      plan: { steps: [{ metric_refs: ["signed:M1"] }] },
    });
  });

  it("已确认机构重新解析失权或换成其他机构时停止，不能回到账号机构", async () => {
    const f = fixture();
    await discoverBoth(f);
    f.request.inquiryAdmission = {
      targets: [acceptedTarget({ metrics: { codes: ["M1"], names: ["测试余额"] } })],
      answerReceipts: [],
    };
    f.resolveOrganizations.mockResolvedValue({
      status: "resolved",
      value: { codes: ["3200"], names: ["账号机构"] },
    });
    expect((await f.call("metric_query", query)).details.code).toBe("INQUIRY_TARGET_SCOPE_CHANGED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    f.resolveOrganizations.mockRejectedValue(
      new BackendApiError(403, "无权", "ORG_SCOPE_FORBIDDEN"),
    );
    await expect(f.call("metric_query", query)).rejects.toMatchObject({ status: 403 });
  });

  it("独立补查须先完成所有已接纳目标，成功回执恢复后可显式离开原目标", async () => {
    const f = fixture();
    await discoverBoth(f);
    f.request.inquiryAdmission = {
      targets: [acceptedTarget({ metrics: { codes: ["M1"], names: ["测试余额"] } })],
      answerReceipts: [],
    };
    expect((await f.call("metric_query", { ...query, independent: true })).details.code).toBe(
      "INQUIRY_TARGET_INCOMPLETE",
    );
    await f.call("metric_query", query);
    const resumed = fixture([...f.messages]);
    resumed.request.inquiryAdmission = f.request.inquiryAdmission;
    await resumed.call("metric_query", { ...query, independent: true, date: "2026-07-31" });
    expect(resumed.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      org_codes: ["3200"],
      start: "2026-07-31",
    });
  });

  it("相同查询条件的不同接纳目标分别记录完成，不能因查询复用漏掉目标", async () => {
    const f = fixture();
    await discoverBoth(f);
    f.request.inquiryAdmission = {
      targets: [
        acceptedTarget({ metrics: { codes: ["M1"], names: ["测试余额"] } }),
        acceptedTarget({
          targetRef: "target-two",
          metrics: { codes: ["M1"], names: ["测试余额"] },
        }),
      ],
      answerReceipts: [],
    };
    await f.call("metric_query", { ...query, target_ref: "target-one" });
    expect((await f.call("metric_query", { ...query, independent: true })).details.code).toBe(
      "INQUIRY_TARGET_INCOMPLETE",
    );
    const second = await f.call("metric_query", { ...query, target_ref: "target-two" });
    expect(second.details.inquiry_target).toMatchObject({ target_ref: "target-two" });
    expect(
      (await f.call("metric_query", { ...query, independent: true, date: "2026-07-31" })).isError,
    ).not.toBe(true);
  });

  it("日期覆盖绑定已接纳指标机构但可查看全部日期，不能当作目标取数完成", async () => {
    const f = fixture();
    await discoverBoth(f);
    f.request.inquiryAdmission = {
      targets: [acceptedTarget({ metrics: { codes: ["M1"], names: ["测试余额"] } })],
      answerReceipts: [],
    };
    const result = await f.call("metric_availability", {
      metric_refs: ["k2"],
      scope: "named",
      org_names: ["3200"],
    });
    expect(f.backend.dataAvailability.mock.calls[0]![0]).toMatchObject({
      metric_codes: ["M1"],
      org_codes: ["3212"],
    });
    expect(f.backend.dataAvailability.mock.calls[0]![0]).not.toHaveProperty("start");
    expect(result.details.inquiry_target).toMatchObject({
      target_ref: "target-one",
      time: { start: "2026-06-30", end: "2026-06-30" },
    });
    expect((await f.call("metric_query", { ...query, independent: true })).details.code).toBe(
      "INQUIRY_TARGET_INCOMPLETE",
    );
    expect(
      (
        await f.call("metric_availability", {
          metric_refs: ["k2"],
          scope: "named",
          org_names: ["3200"],
          independent: true,
        })
      ).details.code,
    ).toBe("INQUIRY_TARGET_INCOMPLETE");
  });

  it("目标日期尚未确定时可查看已确认指标机构的日期覆盖，但不能直接取数", async () => {
    const f = fixture();
    await discoverBoth(f);
    const target = acceptedTarget({
      metrics: { codes: ["M1"], names: ["测试余额"] },
      pending: [{ field: "time", reason: "unresolved" }],
    });
    delete target.time;
    f.request.inquiryAdmission = { targets: [target], answerReceipts: [] };
    const coverage = await f.call("metric_availability", {
      metric_refs: ["k2"],
      scope: "named",
      org_names: ["3200"],
    });
    expect(coverage.isError).not.toBe(true);
    expect(f.backend.dataAvailability.mock.calls[0]?.[0]).toMatchObject({
      metric_codes: ["M1"],
      org_codes: ["3212"],
    });
    expect((await f.call("metric_query", query)).details.code).toBe("INQUIRY_TARGET_UNRESOLVED");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    target.pending.push({ field: "organizations", reason: "declined" });
    expect(
      (
        await f.call("metric_availability", {
          metric_refs: ["k1"],
          scope: "named",
          org_names: ["3200"],
        })
      ).details.code,
    ).toBe("INQUIRY_TARGET_UNRESOLVED");
    expect(f.backend.dataAvailability).toHaveBeenCalledTimes(1);
  });

  it("已接纳动态机构集合重新取得当前成员和权限签名，不复用旧成员快照", async () => {
    const f = fixture();
    await discoverBoth(f);
    f.request.inquiryAdmission = {
      targets: [
        acceptedTarget({
          metrics: { codes: ["M1"], names: ["测试余额"] },
          organizations: {
            codes: ["old-member"],
            names: ["历史成员"],
            scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
          },
        }),
      ],
      answerReceipts: [],
    };
    await f.call("metric_query", query);
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      org_codes: [],
      organization_scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
      scope_fingerprint: "scope-token",
    });
    expect(f.resolveOrganizations).not.toHaveBeenCalled();
  });

  it("已确认排名目标保留主机构与比较范围，其他方法不能提前标记完成", async () => {
    const f = fixture();
    await discoverBoth(f);
    f.request.inquiryAdmission = {
      targets: [
        acceptedTarget({
          metrics: { codes: ["M1"], names: ["测试余额"] },
          organizations: { codes: ["3200"], names: ["测试机构"] },
          comparisonOrganizations: {
            codes: ["3200", "3201"],
            names: ["测试机构", "测试分行"],
            scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
          },
        }),
      ],
      answerReceipts: [],
    };
    expect((await f.call("metric_query", query)).details.code).toBe(
      "INQUIRY_TARGET_METHOD_REQUIRED",
    );
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const result = await f.call("metric_query", {
      ...query,
      method: "ranking",
      top_n: 1,
      position: "bottom",
    });
    expect(result.details.inquiry_target).toMatchObject({
      target_organizations: { codes: ["3200"] },
      organizations: { codes: ["3200", "3201"] },
      comparison_organizations: { codes: ["3200", "3201"] },
    });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      plan: { steps: [{ method: "ranking", top_n: 2 }] },
      organization_scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
    });
  });

  it("旧回合的已接纳目标回执不能开放本轮独立补查", async () => {
    const f = fixture([
      {
        ...priorBatch("M1", "2026-08-27"),
        details: evidence({
          execution_turn_id: "old-operation",
          inquiry_target: { target_ref: "target-one" },
        }),
      } as AgentMessage,
    ]);
    f.request.inquiryAdmission = { targets: [acceptedTarget()], answerReceipts: [] };
    expect((await f.call("metric_query", { ...query, independent: true })).details.code).toBe(
      "INQUIRY_TARGET_INCOMPLETE",
    );
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("同次查询只读取一次授权历史，后续调用仍能看到新增回执", async () => {
    const f = fixture();
    await f.call("metric_search", { keywords: ["余额"] });
    const messages = vi.fn(() => Promise.resolve([...f.messages]));
    f.request.turnMessages = messages;
    await f.call("metric_query", { ...query, date: "2026-07-31" });
    expect(messages).toHaveBeenCalledTimes(1);
    const repeated = await f.call("metric_query", { ...query, date: "2026-07-31" });
    expect(messages).toHaveBeenCalledTimes(2);
    expect(repeated.details).toMatchObject({ reused: true, evidence_ref: "e1" });
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it("近期上下文之外的当前分支历史运行可重新授权读取，不重新查询", async () => {
    const f = fixture();
    await f.bridge.setConversationId("conv-1");
    const analysisSource = vi.fn(() =>
      Promise.resolve({ run_ref: "analysis:old", scope_id: "old-op" }),
    );
    f.request.history = { ...f.request.history, analysisSource };
    f.backend.analysisEvidence.mockResolvedValue(
      evidence({ run_ref: "analysis:old", scope_id: "old-op" }),
    );
    const result = await f.call("analysis_read", { run_ref: "analysis:old" });
    expect(analysisSource).toHaveBeenCalledWith("analysis:old");
    expect(f.backend.analysisEvidence).toHaveBeenCalledWith(
      "analysis:old",
      "conv-1",
      expect.any(Object),
    );
    expect(result.details).toMatchObject({
      run_ref: "analysis:old",
      result_reused: true,
      execution_turn_id: "old-op",
    });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("历史接口未找到当前分支来源时不能读取猜测的运行", async () => {
    const f = fixture();
    await f.bridge.setConversationId("conv-1");
    f.request.history = {
      ...f.request.history,
      analysisSource: vi.fn(() => Promise.resolve(null)),
    };
    const result = await f.call("analysis_read", { run_ref: "other-branch" });
    expect(result).toMatchObject({ isError: true, details: { code: "ANALYSIS_RUN_NOT_FOUND" } });
    expect(f.backend.analysisEvidence).not.toHaveBeenCalled();
  });

  it("较早历史权限失效时停止读取，不从账号条件重新查询", async () => {
    const f = fixture();
    await f.bridge.setConversationId("conv-1");
    const forbidden = new BackendApiError(403, "历史来源已撤权", "FORBIDDEN");
    f.request.history = {
      ...f.request.history,
      analysisSource: vi.fn(() => Promise.reject(forbidden)),
    };
    await expect(f.call("analysis_read", { run_ref: "analysis:old" })).rejects.toBe(forbidden);
    expect(f.backend.analysisEvidence).not.toHaveBeenCalled();
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it.each(["catalog_only", "approved"])(
    "检索结果保留正式口径审核状态与限制（%s）",
    async (status) => {
      const f = fixture();
      const candidate = {
        ...descriptor,
        semantic_status: status,
        semantic_source: "已维护目录",
        limitations: ["统计频率未审核，不能把取值差异当作单月发生额。"],
        description: "期末余额",
        value_basis: "当日数",
        metadata_version: "internal-version",
      };
      f.backend.analysisCatalog.mockResolvedValue({
        items: [candidate],
        total: 1,
        page: 1,
        page_size: 12,
      });
      const result = await f.call("metric_search", { keywords: ["余额", "规模"] });
      const view = JSON.parse(result.content[0].text) as { items: unknown[]; results: unknown };
      expect(view.items).toEqual([
        expect.objectContaining({
          binding_ref: "k1",
          code: "M1",
          semantic_status: status,
          semantic_source: candidate.semantic_source,
          limitations: candidate.limitations,
          description: candidate.description,
          value_basis: candidate.value_basis,
        }),
      ]);
      expect(view.items[0]).not.toHaveProperty("metadata_version");
      expect(JSON.stringify(view)).not.toContain("signed:M1");
      expect(view.results).toHaveLength(2);
      await f.call("metric_query", query);
      expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
        plan: { steps: [expect.objectContaining({ metric_refs: ["signed:M1"] })] },
      });
    },
  );

  it.each([false, true])(
    "同一指标按本次机构恢复日期，不受其他机构最后查询影响（顺序反转=%s）",
    async (reverse) => {
      const history = [
        priorBatch("M1", "2026-08-27", "3208"),
        priorBatch("M1", "2026-07-31", "3209"),
      ];
      const f = fixture([
        ...(reverse ? history.reverse() : history),
        { role: "user", content: "甲行同比呢", timestamp: 1 },
      ]);
      await discoverBoth(f);
      await f.call("metric_query", { ...query, org_names: ["3208"] });
      expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
        org_codes: ["3208"],
        start: "2026-08-27",
        end: "2026-08-27",
      });
    },
  );

  it.each([false, true])(
    "多机构不同期间按机构与指标分组，不制造交叉条件（同回执=%s）",
    async (combined) => {
      const left = priorBatch("M1", "2026-08-27", "3208"),
        right = priorBatch("M1", "2026-07-31", "3209");
      if (left.role !== "toolResult" || right.role !== "toolResult")
        throw new Error("invalid fixture");
      const history = combined
        ? [
            {
              ...left,
              details: evidence({
                org_codes: ["3208", "3209"],
                analysis_date: null,
                actual_dates: ["2026-08-27", "2026-07-31"],
                evidence_items: [
                  {
                    ref: "a",
                    type: "fact",
                    metric_code: "M1",
                    org_code: "3208",
                    date: "2026-08-27",
                  },
                  {
                    ref: "b",
                    type: "fact",
                    metric_code: "M1",
                    org_code: "3209",
                    date: "2026-07-31",
                  },
                ],
              }),
            },
          ]
        : [left, right];
      const f = fixture([...history, { role: "user", content: "两家同比呢", timestamp: 1 }]);
      await discoverBoth(f);
      const result = await f.call("metric_query", { ...query, org_names: ["3208", "3209"] });
      expect(result.details.code).toBe("ANALYSIS_DATE_GROUPS_REQUIRED");
      expect(
        (JSON.parse(result.content[0].text) as { resolution: { date_groups: unknown } }).resolution
          .date_groups,
      ).toEqual([
        { metric_refs: ["k1"], org_codes: ["3208"], date: "2026-08-27" },
        { metric_refs: ["k1"], org_codes: ["3209"], date: "2026-07-31" },
      ]);
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      await f.call("metric_query", { ...query, org_names: ["3208", "3209"], date: "7月末" });
      expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
        org_codes: ["3208", "3209"],
        start: "2026-07-31",
      });
    },
  );

  it("切换未查过的机构时不能从同指标多个期间任取最后一个", async () => {
    const f = fixture([
      priorBatch("M1", "2026-08-27", "3208"),
      priorBatch("M1", "2026-07-31", "3209"),
      { role: "user", content: "丙行的呢", timestamp: 1 },
    ]);
    await discoverBoth(f);
    const result = await f.call("metric_query", { ...query, org_names: ["3210"] });
    expect(result.details.code).toBe("ANALYSIS_CONTEXT_UNAVAILABLE");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("本轮补查其他机构后仍按所选机构的最近期间恢复", async () => {
    const f = fixture([
      priorBatch("M1", "2026-08-27", "3208"),
      { role: "user", content: "分别看看", timestamp: 1 },
      priorBatch("M1", "2026-07-31", "3209"),
    ]);
    await discoverBoth(f);
    await f.call("metric_query", { ...query, org_names: ["3208"] });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      org_codes: ["3208"],
      start: "2026-08-27",
    });
  });

  it.each([
    ["3209", "3208"],
    ["3208", "3209"],
  ])("本轮原文共同日期优先于各机构旧日期，批次顺序%j", async (...orgs) => {
    const f = fixture([
      priorBatch("M1", "2026-08-27", "3208"),
      { role: "user", content: "甲乙都看7月末", timestamp: 1 },
    ]);
    f.request.originalMessage = "甲乙两行都看2026年7月末的余额";
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2026-07-31", end: "2026-07-31" },
      metadata: {
        source_calendar: { ranges: [{ start: "2026-07-31", end: "2026-07-31" }], unresolved: [] },
      },
    });
    f.backend.analysisExecute.mockImplementation((spec) =>
      Promise.resolve(
        evidence({
          org_codes: spec.org_codes,
          analysis_date: "2026-07-31",
          evidence_items: [
            {
              ref: "value",
              type: "fact",
              metric_code: "M1",
              org_code: (spec.org_codes as string[])[0],
              date: "2026-07-31",
            },
          ],
        }),
      ),
    );
    await discoverBoth(f);
    for (const org of orgs) await f.call("metric_query", { ...query, org_names: [org] });
    expect(f.backend.analysisExecute.mock.calls).toHaveLength(2);
    expect(f.backend.analysisExecute.mock.calls.map((call) => call[0].start)).toEqual([
      "2026-07-31",
      "2026-07-31",
    ]);
  });

  it.each(["institution", "metric"])(
    "旧完整回执缺少目标%s时，不能使用其他目标的全局日期",
    async (missing) => {
      const f = fixture([
        legacyQuery({
          query_evidence: {
            logical_dsl: {
              metrics: ["M1", "M2"],
              orgs: ["3208", "3209"],
              time: { preset: "latest" },
            },
            query_dates: { complete: true, actual_dates: ["2026-08-27"] },
          },
          facts: [{ metric_code: "M1", org_code: "3208", date: "2026-08-27" }],
          fact_count: 1,
          facts_truncated: false,
        }),
        { role: "user", content: "继续看", timestamp: 1 },
      ]);
      await discoverBoth(f);
      const result = await f.call("metric_query", {
        ...query,
        metric_refs: [missing === "metric" ? "k2" : "k1"],
        org_names: [missing === "institution" ? "3209" : "3208"],
      });
      expect(result.details.code).toBe("ANALYSIS_CONTEXT_UNAVAILABLE");
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    },
  );

  it("旧完整事实同指标跨机构也保留日期对应，截断事实不推断", async () => {
    const facts = [
      { metric_code: "M1", org_code: "3208", date: "2026-08-27" },
      { metric_code: "M1", org_code: "3209", date: "2026-07-31" },
    ];
    for (const truncated of [false, true]) {
      const f = fixture([
        legacyQuery({
          query_evidence: { logical_dsl: { metrics: ["M1"], orgs: ["3208", "3209"] } },
          facts,
          fact_count: truncated ? 20 : 2,
          facts_truncated: truncated,
        }),
        { role: "user", content: "甲行同比呢", timestamp: 1 },
      ]);
      await discoverBoth(f);
      const result = await f.call("metric_query", { ...query, org_names: ["3208"] });
      if (truncated) {
        expect(result.details.code).toBe("ANALYSIS_CONTEXT_UNAVAILABLE");
        expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      } else
        expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
          org_codes: ["3208"],
          start: "2026-08-27",
        });
    }
  });

  it("多机构同比回执的比较基期不覆盖本次观测日", async () => {
    const facts = [
      {
        metric_name: "余额",
        org_name: "甲行",
        org_code: "3208",
        date: "2026-08-27",
        value_role: "分析时点",
      },
      {
        metric_name: "余额",
        org_name: "甲行",
        org_code: "3208",
        date: "2025-08-27",
        value_role: "比较基期",
      },
      {
        metric_name: "余额",
        org_name: "乙行",
        org_code: "3209",
        date: "2026-07-31",
        value_role: "分析时点",
      },
    ];
    const previous = priorBatch("M1", "2026-08-27", "3208");
    if (previous.role !== "toolResult") throw new Error("invalid fixture");
    previous.details = evidence({
      org_codes: ["3208", "3209"],
      actual_dates: ["2026-08-27", "2026-07-31"],
      rows: facts.map((fact) => ({ ...fact, stat_date: fact.date })),
      evidence_items: facts.map((fact, index) => ({
        ...fact,
        metric_code: "M1",
        type: "fact",
        ref: `v${index}`,
      })),
    });
    const f = fixture([previous, { role: "user", content: "甲行环比呢", timestamp: 1 }]);
    await discoverBoth(f);
    await f.call("metric_query", { ...query, org_names: ["3208"] });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      start: "2026-08-27",
      end: "2026-08-27",
    });
  });

  it("换主题的新指标不自动继承旧主题日期，模型可明确指定日期继续", async () => {
    const f = fixture([
      priorBatch("M1", "2026-08-27", "3208"),
      { role: "user", content: "现在看收入", timestamp: 1 },
    ]);
    await discoverBoth(f);
    expect(
      (await f.call("metric_query", { ...query, metric_refs: ["k2"], org_names: ["3208"] })).details
        .code,
    ).toBe("ANALYSIS_CONTEXT_UNAVAILABLE");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query", {
      ...query,
      metric_refs: ["k2"],
      org_names: ["3208"],
      date: "7月末",
    });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({ start: "2026-07-31" });
  });

  it.each(["metric_query", "metric_availability"])(
    "%s 不再把 current 隐式解释为账号或历史机构",
    async (name) => {
      for (const initial of [
        [],
        [
          priorBatch("M1", "2026-08-27"),
          {
            role: "user",
            content: "改看另一家银行的贷款质量",
            timestamp: 1,
          } satisfies AgentMessage,
        ],
      ]) {
        const f = fixture(initial);
        f.request.originalMessage = "改看另一家银行的贷款质量";
        await f.call("metric_search", { keywords: ["余额"] });
        const result = await f.call(
          name,
          name === "metric_query"
            ? { ...query, scope: "current", org_names: undefined }
            : { metric_refs: ["k1"], scope: "current" },
        );
        expect(result.isError).toBe(true);
        expect(result.details.code).toBe("ANALYSIS_SCOPE_INVALID");
        expect(f.backend.analysisExecute).not.toHaveBeenCalled();
        expect(f.backend.dataAvailability).not.toHaveBeenCalled();
        expect(f.backend.resolveOrganizationScope).not.toHaveBeenCalled();
      }
    },
  );

  it("新工具协议只提供明确机构或授权农商行集合，避免继续建议 current", () => {
    for (const tool of createInquiryQueryTools().filter((tool) =>
      ["metric_query", "metric_availability"].includes(tool.name),
    )) {
      expect(JSON.stringify(tool.parameters)).not.toContain('"const":"current"');
    }
  });

  it.each(["metric_query", "metric_availability"])(
    "%s 修正旧 current 参数后工具可继续执行",
    async (name) => {
      const f = fixture();
      await discoverBoth(f);
      const input = name === "metric_query" ? query : { metric_refs: ["k1"] };
      expect(
        (await f.call(name, { ...input, scope: "current", org_names: undefined })).isError,
      ).toBe(true);
      const result = await f.call(name, { ...input, scope: "named", org_names: ["测试分行"] });
      expect(result.isError).not.toBe(true);
      const execute =
        name === "metric_query" ? f.backend.analysisExecute : f.backend.dataAvailability;
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]![0]).toMatchObject({ org_codes: ["3201"] });
    },
  );

  it.each(["metric_query", "metric_availability"])(
    "%s 严格使用模型明确选择的机构，不受历史查询顺序影响",
    async (name) => {
      for (const orgs of [["3200"], ["3208"], ["3209"], ["3208", "3209"]]) {
        const f = fixture([
          priorBatch("M1", "2026-08-27", "3208"),
          priorBatch("M2", "2026-07-31", "3209"),
          { role: "user", content: "继续看余额", timestamp: 1 },
        ]);
        await discoverBoth(f);
        const input = name === "metric_query" ? query : { metric_refs: ["k1"] };
        expect(
          (await f.call(name, { ...input, scope: "named", org_names: orgs })).isError,
        ).not.toBe(true);
        const execute =
          name === "metric_query" ? f.backend.analysisExecute : f.backend.dataAvailability;
        expect(execute.mock.calls[0]![0]).toMatchObject({ org_codes: orgs });
        expect(f.resolveOrganizations).toHaveBeenCalledWith(orgs);
        if (name === "metric_query")
          expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
            start: "2026-08-27",
            end: "2026-08-27",
          });
      }
    },
  );

  it("同轮纠正或切换机构后，后续查询不被第一批机构覆盖", async () => {
    const f = fixture();
    await discoverBoth(f);
    await f.call("metric_query", query);
    await f.call("metric_query", { ...query, org_names: ["3201"] });
    await f.call("metric_query", {
      ...query,
      org_names: ["3201"],
      metric_refs: ["k2"],
      date: "7月末",
    });
    expect(f.backend.analysisExecute.mock.calls.map((call) => call[0].org_codes)).toEqual([
      ["3200"],
      ["3201"],
      ["3201"],
    ]);
  });

  it.each(["metric_query", "metric_availability"])(
    "%s 机构未决或失权时不替换成账号机构",
    async (name) => {
      const f = fixture();
      await discoverBoth(f);
      const input = { ...query, org_names: ["不可用机构"] };
      f.resolveOrganizations.mockResolvedValueOnce({ status: "not_found" });
      expect((await f.call(name, input)).details.code).toBe("ANALYSIS_SCOPE_UNRESOLVED");
      f.resolveOrganizations.mockRejectedValueOnce(new BackendApiError(403, "无权", "FORBIDDEN"));
      await expect(f.call(name, input)).rejects.toMatchObject({ status: 403 });
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
      expect(f.backend.dataAvailability).not.toHaveBeenCalled();
    },
  );

  it.each(["latest", "最新一期"])("最新数据策略%s直接查询，不绕路探测可用日期", async (date) => {
    const f = fixture();
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { preset: "latest" },
      metadata: { source_calendar: { ranges: [], unresolved: [] } },
    });
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", { ...query, date });
    expect(result.details).toMatchObject({ kind: "analysis_evidence", status: "succeeded" });
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      date_selection: "latest_snapshot",
    });
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).not.toHaveProperty("start");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    expect(f.backend.dataAvailability).not.toHaveBeenCalled();
  });

  it("同轮最新主目标重复取数复用原请求，不因实际统计日生成新证据", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    f.resolveDate.mockResolvedValue({ status: "resolved", value: { preset: "latest" } });
    await f.call("metric_search", { keywords: ["余额"] });
    const first = await f.call("metric_query", {
      ...query,
      target_change: {
        mode: "new",
        topic: "余额",
        organizations: { mode: "replace", scope: "named", names: ["3200"] },
        date: "latest",
      },
    });
    const repeated = await f.call("metric_query", { ...query, purpose: "确认同一个余额" });
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    expect(repeated.details).toMatchObject({
      kind: "inquiry_query_reuse",
      reused: true,
      no_new_evidence: true,
      evidence_ref: "e1",
      run_ref: first.details.run_ref,
    });
    expect(JSON.parse(repeated.content[0].text)).toMatchObject({
      reused: true,
      no_new_evidence: true,
      evidence_ref: "e1",
    });
    expect(currentTurnEvidence(f.messages)).toHaveLength(1);
  });

  it("旧协议省略日期沿用已查实际日时仍复用最新查询结果", async () => {
    const f = fixture();
    f.resolveDate.mockResolvedValue({ status: "resolved", value: { preset: "latest" } });
    await f.call("metric_search", { keywords: ["余额"] });
    const first = await f.call("metric_query", { ...query, date: "latest" });
    const repeated = await f.call("metric_query", query);
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    expect(first.details).toHaveProperty("resolved_query_key");
    expect(first.details.query_key).not.toBe(first.details.resolved_query_key);
    expect(repeated.details).toMatchObject({
      kind: "inquiry_query_reuse",
      evidence_ref: "e1",
      no_new_evidence: true,
    });
    expect(currentTurnEvidence(f.messages)).toHaveLength(1);
  });

  it("追问明确查询最新时不沿用历史统计日", async () => {
    const f = fixture([
      { role: "user", content: "看七月余额", timestamp: 0 },
      priorBatch("M1", "2026-07-31", "3200"),
      { role: "user", content: "现在最新的呢", timestamp: 1 },
    ]);
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { preset: "latest" },
      metadata: { source_calendar: { ranges: [], unresolved: [] } },
    });
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", { ...query, date: "latest" });
    expect(result.details).toMatchObject({ kind: "analysis_evidence", status: "succeeded" });
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      date_selection: "latest_snapshot",
    });
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).not.toHaveProperty("start");
  });

  it("最新数据策略不能覆盖原文明示的月末目标", async () => {
    const f = fixture();
    f.request.originalMessage = "2026年8月末的余额";
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { preset: "latest" },
      metadata: {
        source_calendar: { ranges: [{ start: "2026-08-31", end: "2026-08-31" }], unresolved: [] },
      },
    });
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", { ...query, date: "latest" });
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      date_selection: "exact",
      start: "2026-08-31",
      end: "2026-08-31",
    });
  });

  it("点击时间覆盖优先于模型日期、原文和历史，且同轮分批保持一致", async () => {
    const f = mixedPrior();
    f.request.originalMessage = "切换口径：2026年6月末";
    f.request.timeOverride = { start: "2026-06-30", end: "2026-06-30" };
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { preset: "latest" },
      metadata: {
        source_calendar: { ranges: [{ start: "2026-08-31", end: "2026-08-31" }], unresolved: [] },
      },
    });
    await discoverBoth(f);
    await f.call("metric_query", { ...query, org_names: ["3209"], date: "latest" });
    await f.call("metric_query", {
      ...query,
      org_names: ["3209"],
      metric_refs: ["k2"],
      date: "2026-07-31",
    });
    expect(
      f.backend.analysisExecute.mock.calls.map((call) => ({
        date_selection: call[0].date_selection,
        start: call[0].start,
        end: call[0].end,
      })),
    ).toEqual([
      { date_selection: "exact", start: "2026-06-30", end: "2026-06-30" },
      { date_selection: "exact", start: "2026-06-30", end: "2026-06-30" },
    ]);
    expect(f.resolveDate).not.toHaveBeenCalled();
  });

  it.each([
    { trend: false, selection: "latest_in_range" },
    { trend: true, selection: "all_in_range" },
  ])("点击旧区间口径保留可信查询的记录选择：$selection", async ({ trend, selection }) => {
    const f = fixture([
      legacyQuery({
        query_evidence: {
          logical_dsl: {
            metrics: ["M1"],
            orgs: ["3212"],
            time: { start: "2024-01-01", end: "2026-08-31" },
            ops: trend ? [{ type: "trend" }] : [],
          },
          query_dates: { complete: true, actual_dates: ["2026-06-30"], uniform_date: "2026-06-30" },
        },
      }),
      { role: "user", content: "切换口径：最近三个完整年度", timestamp: 1 },
    ]);
    f.request.timeOverride = { start: "2023-01-01", end: "2025-12-31" };
    await discoverBoth(f);
    const result = await f.call("metric_query", { ...query, org_names: ["3212"], date: "latest" });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      date_selection: selection,
      start: "2023-01-01",
      end: "2025-12-31",
    });
    expect(result.details.inquiry_date).toEqual({
      date_selection: selection,
      start: "2023-01-01",
      end: "2025-12-31",
    });
    expect(f.resolveDate).not.toHaveBeenCalled();
  });

  it("同批历史区间记录选择不同则分组，不把全部日期悄悄改成区间最新", async () => {
    const history = [false, true].map((trend, index) =>
      legacyQuery({
        query_evidence: {
          logical_dsl: {
            metrics: [index ? "M2" : "M1"],
            orgs: ["3212"],
            time: { start: "2024-01-01", end: "2026-08-31" },
            ops: trend ? [{ type: "trend" }] : [],
          },
          query_dates: { complete: true, actual_dates: ["2026-06-30"], uniform_date: "2026-06-30" },
        },
      }),
    );
    const f = fixture([...history, { role: "user", content: "切换口径", timestamp: 1 }]);
    f.request.timeOverride = { start: "2023-01-01", end: "2025-12-31" };
    await discoverBoth(f);
    const result = await f.call("metric_query", {
      ...query,
      metric_refs: ["k1", "k2"],
      org_names: ["3212"],
    });
    expect(result).toMatchObject({
      isError: true,
      details: { code: "ANALYSIS_DATE_GROUPS_REQUIRED" },
    });
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query", { ...query, org_names: ["3212"] });
    await f.call("metric_query", { ...query, metric_refs: ["k2"], org_names: ["3212"] });
    expect(f.backend.analysisExecute.mock.calls.map((call) => call[0].date_selection)).toEqual([
      "latest_in_range",
      "all_in_range",
    ]);
  });

  it("日期解析器的有效备选口径随查询回执保留", async () => {
    const f = fixture();
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2023-08-28", end: "2026-08-27" },
      alternative: { label: "最近三个完整年度", start: "2023-01-01", end: "2025-12-31" },
    });
    await discoverBoth(f);
    const result = await f.call("metric_query", { ...query, date: "近三年" });
    expect(result.details.time_variants).toEqual([
      { label: "最近三个完整年度", start: "2023-01-01", end: "2025-12-31" },
    ]);
  });

  it.each([
    { label: "无效日", start: "2026-02-30", end: "2026-03-01" },
    { label: "倒序区间", start: "2026-03-01", end: "2026-02-28" },
    { label: " ", start: "2026-01-01", end: "2026-01-31" },
  ])("无效备选口径不进入查询回执：$label", async (alternative) => {
    const f = fixture();
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2023-08-28", end: "2026-08-27" },
      alternative,
    });
    f.backend.analysisExecute.mockResolvedValue(evidence({ time_variants: [alternative] }));
    await discoverBoth(f);
    const result = await f.call("metric_query", { ...query, date: "近三年" });
    expect(result.details).not.toHaveProperty("time_variants");
  });

  it("原文绑定改变了解析目标时不透传模型日期对应的备选", async () => {
    const f = fixture();
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2023-08-28", end: "2026-08-27" },
      alternative: { label: "最近三个完整年度", start: "2023-01-01", end: "2025-12-31" },
      metadata: {
        source_calendar: { ranges: [{ start: "2026-08-31", end: "2026-08-31" }], unresolved: [] },
      },
    });
    await discoverBoth(f);
    const result = await f.call("metric_query", { ...query, date: "近三年" });
    expect(result.details).not.toHaveProperty("time_variants");
  });

  it("点击时间覆盖后不再次展示旧备选口径", async () => {
    const f = fixture();
    f.request.timeOverride = { start: "2023-01-01", end: "2025-12-31" };
    f.backend.analysisExecute.mockResolvedValue(
      evidence({
        time_variants: [{ label: "最近三个完整年度", start: "2023-01-01", end: "2025-12-31" }],
      }),
    );
    await discoverBoth(f);
    const result = await f.call("metric_query", { ...query, date: "近三年" });
    expect(result.details).not.toHaveProperty("time_variants");
  });

  it.each(["2026-08-27", "2026年8月末", undefined])(
    "首批取数按原文唯一明确月末绑定，不使用模型改写的%s",
    async (date) => {
      const f = fixture();
      f.request.originalMessage = "2026年8月末全行不良贷款余额";
      f.resolveDate.mockResolvedValue({
        status: "resolved",
        value: { start: "2026-08-27", end: "2026-08-27" },
        metadata: {
          source_calendar: {
            ranges: [{ start: "2026-08-31", end: "2026-08-31" }],
            unresolved: [],
          },
        },
      });
      await f.call("metric_search", { keywords: ["余额"] });
      await f.call("metric_query", { ...query, ...(date ? { date } : {}) });
      expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
        date_selection: "exact",
        start: "2026-08-31",
        end: "2026-08-31",
      });
      expect(f.resolveDate).toHaveBeenCalledTimes(1);
      expect(f.backend.resolveBusinessField).toHaveBeenCalledWith(
        "date",
        [date ?? "latest"],
        expect.anything(),
        undefined,
        expect.objectContaining({ source_question: f.request.originalMessage }),
      );
    },
  );

  it.each([undefined, "2026-08-27"])(
    "重复提及同一原文日期仍是唯一目标（模型date=%s）",
    async (date) => {
      const f = fixture();
      f.request.originalMessage = "2026年8月末的贷款余额和2026年8月末的不良率分别是多少";
      f.resolveDate.mockResolvedValue({
        status: "resolved",
        value: { start: "2026-08-27", end: "2026-08-27" },
        metadata: {
          source_calendar: {
            ranges: [
              { start: "2026-08-31", end: "2026-08-31" },
              { end: "2026-08-31", start: "2026-08-31" },
            ],
            unresolved: [],
          },
        },
      });
      await f.call("metric_search", { keywords: ["余额"] });
      await f.call("metric_query", { ...query, ...(date ? { date } : {}) });
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        start: "2026-08-31",
        end: "2026-08-31",
      });
    },
  );

  it("长问题只放入source_question，不占用单个日期表达字段", async () => {
    const f = fixture();
    f.request.originalMessage = "请提供相关说明。".repeat(600) + "2026年8月末余额";
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2026-08-27", end: "2026-08-27" },
      metadata: {
        source_calendar: {
          ranges: [{ start: "2026-08-31", end: "2026-08-31" }],
          unresolved: [],
        },
      },
    });
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", query);
    expect(f.request.originalMessage.length).toBeGreaterThan(4000);
    expect(f.backend.resolveBusinessField).toHaveBeenCalledWith(
      "date",
      ["latest"],
      expect.anything(),
      undefined,
      expect.objectContaining({ source_question: f.request.originalMessage }),
    );
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      start: "2026-08-31",
      end: "2026-08-31",
    });
  });

  it("目标日已执行为空后，可补查另一期参考值并保留原目标回执", async () => {
    const f = fixture();
    f.request.originalMessage = "2026年8月末全行不良贷款余额";
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2026-08-27", end: "2026-08-27" },
      metadata: {
        source_calendar: {
          ranges: [{ start: "2026-08-31", end: "2026-08-31" }],
          unresolved: [],
        },
      },
    });
    f.backend.analysisExecute.mockResolvedValueOnce(
      evidence({
        run_ref: "analysis:empty",
        date_selection: "exact",
        requested_start: "2026-08-31",
        requested_end: "2026-08-31",
        actual_dates: [],
        analysis_date: null,
        evidence_items: [],
        complete: false,
      }),
    );
    await f.call("metric_search", { keywords: ["余额"] });
    const target = await f.call("metric_query", { ...query, date: "2026-08-27" });
    await f.call("metric_availability", {
      metric_refs: ["k1"],
      scope: "named",
      org_names: ["3200"],
    });
    await f.call("metric_query", { ...query, purpose: "补查其他日期供参考", date: "2026-08-27" });
    expect(f.backend.analysisExecute.mock.calls.map((call) => call[0].start)).toEqual([
      "2026-08-31",
      "2026-08-27",
    ]);
    expect(target.details.requested_start).toBe("2026-08-31");
    expect(target.details.evidence_items).toEqual([]);
  });

  it("历史重读不是本轮目标取数，不能绕过首次查询的原文日期", async () => {
    const f = fixture([
      priorBatch("M1", "2026-08-27"),
      { role: "user", content: "2026年8月末余额", timestamp: 1 },
    ]);
    f.request.originalMessage = "2026年8月末余额";
    f.bridge.conversationId = "conv-1";
    f.backend.analysisEvidence.mockResolvedValue(evidence({ run_ref: "run-M1" }));
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2026-08-27", end: "2026-08-27" },
      metadata: {
        source_calendar: {
          ranges: [{ start: "2026-08-31", end: "2026-08-31" }],
          unresolved: [],
        },
      },
    });
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("analysis_read", { run_ref: "run-M1" });
    await f.call("metric_query", { ...query, date: "2026-08-27" });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      start: "2026-08-31",
      end: "2026-08-31",
    });
  });

  it("原文没有日期时继续继承已有期间，不把整句解析失败变成日期澄清", async () => {
    const f = fixture([
      priorBatch("M1", "2026-08-27"),
      { role: "user", content: "那另一家呢", timestamp: 1 },
    ]);
    f.resolveDate.mockResolvedValue({
      status: "invalid",
      metadata: {
        source_calendar: { ranges: [], unresolved: [] },
      },
    });
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", query);
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      start: "2026-08-27",
      end: "2026-08-27",
    });
  });

  it.each([
    { ranges: [], unresolved: ["日期表达未完整解析"] },
    {
      ranges: [
        { start: "2026-07-31", end: "2026-07-31" },
        { start: "2026-08-31", end: "2026-08-31" },
      ],
      unresolved: [],
    },
  ])("省略日期时不从未决或多个原文期间猜一个日期", async (source_calendar) => {
    const f = fixture();
    f.resolveDate.mockResolvedValue({ status: "invalid", metadata: { source_calendar } });
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", query);
    expect(result.isError).toBe(true);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("多个原文期间保留本批明确选择，不能一律改成其中第一个", async () => {
    const f = fixture();
    f.resolveDate.mockResolvedValue({
      status: "resolved",
      value: { start: "2026-07-31", end: "2026-07-31" },
      metadata: {
        source_calendar: {
          ranges: [
            { start: "2026-08-31", end: "2026-08-31" },
            { start: "2026-07-31", end: "2026-07-31" },
          ],
          unresolved: [],
        },
      },
    });
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", { ...query, date: "2026年7月末" });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      start: "2026-07-31",
      end: "2026-07-31",
    });
  });

  it.each([3, 60, 120])("未指定排名数量时覆盖本次授权%d家机构，沿用100上限", async (count) => {
    const f = fixture();
    f.backend.resolveOrganizationScope.mockResolvedValue({
      status: "resolved",
      value: {
        codes: Array.from({ length: count }, (_, index) => `O${index}`),
        names: Array.from({ length: count }, (_, index) => `测试机构${index}`),
        scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
        scope_fingerprint: "scope-token",
      },
    });
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", {
      ...query,
      org_names: undefined,
      scope: "all_banks",
      method: "ranking",
    });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      plan: { steps: [{ top_n: Math.min(count, 100), position: "top" }] },
    });
    const repeated = await f.call("metric_query", {
      ...query,
      org_names: undefined,
      scope: "all_banks",
      method: "ranking",
      top_n: Math.min(count, 100),
    });
    expect(repeated.details.reused).toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });

  it("显式排名数量保持不变，与省略数量的完整范围查询使用不同身份", async () => {
    const f = fixture();
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", {
      ...query,
      org_names: undefined,
      scope: "all_banks",
      method: "ranking",
      top_n: 1,
      position: "bottom",
    });
    await f.call("metric_query", {
      ...query,
      org_names: undefined,
      scope: "all_banks",
      method: "ranking",
      position: "bottom",
    });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      plan: { steps: [{ top_n: 1, position: "bottom" }] },
    });
    expect(f.backend.analysisExecute.mock.calls[1]![0]).toMatchObject({
      plan: { steps: [{ top_n: 2, position: "bottom" }] },
    });
  });

  it("明确单日查无事实也继承原统计日，不认为条件丢失或重查最新", async () => {
    const prior = priorBatch("M1", "2026-08-31");
    if (prior.role === "toolResult")
      prior.details = evidence({
        execution_turn_id: "previous-op",
        analysis_date: undefined,
        date_selection: "exact",
        requested_start: "2026-08-31",
        requested_end: "2026-08-31",
        actual_dates: [],
        evidence_items: [],
      });
    const f = fixture([prior, { role: "user", content: "那同比呢", timestamp: 1 }]);
    await discoverBoth(f);
    await f.call("metric_query", query);
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      date_selection: "exact",
      start: "2026-08-31",
      end: "2026-08-31",
    });
  });

  it("日期覆盖工具用正式指标和受控机构查询明确区间，保留分页和权限所需机构范围", async () => {
    const f = fixture();
    await discoverBoth(f);
    const result = await f.call("metric_availability", {
      metric_refs: ["k1"],
      scope: "named",
      org_names: ["测试分行"],
      start: "2026-04-01",
      end: "2026-04-30",
      page: 2,
      page_size: 10,
    });
    expect(f.backend.dataAvailability).toHaveBeenCalledWith(
      {
        dimension: "dates",
        metric_codes: ["M1"],
        org_codes: ["3201"],
        start: "2026-04-01",
        end: "2026-04-30",
        match: "any",
        page: 2,
        page_size: 10,
      },
      expect.anything(),
    );
    expect(result.details).toMatchObject({
      kind: "data_availability",
      status: "succeeded",
      request: { org_codes: ["3201"] },
      groups: [{ latest: "2026-04-29", has_more: true }],
      page: 2,
    });
    expect(result.details).not.toHaveProperty("public_answer");
    expect(result.terminate).not.toBe(true);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("同轮相同覆盖条件复用日期证据，机构别名仍先解析", async () => {
    const f = fixture();
    await discoverBoth(f);
    const input = { metric_refs: ["k1"], scope: "named", org_names: ["测试分行"] };
    const first = await f.call("metric_availability", input);
    const repeated = await f.call("metric_availability", { ...input, org_names: ["3201"] });
    expect(JSON.parse(repeated.content[0].text)).toMatchObject({
      reused: true, no_new_evidence: true, groups: [{ dates: ["2026-04-29"], has_more: true }],
    });
    expect(repeated.details.groups).toEqual(first.details.groups);
    expect(repeated.isError).not.toBe(true);
    expect(f.backend.dataAvailability).toHaveBeenCalledTimes(1);
    expect(f.resolveOrganizations).toHaveBeenCalledTimes(2);
    expect(inquiryToolAdmission(f.messages, "metric_query", query)).toBeUndefined();
  });

  it("覆盖条件改变或进入新回合继续查询，不推导子区间和单指标是否有数", async () => {
    const f = fixture();
    await discoverBoth(f);
    const input = { metric_refs: ["k1", "k2"], scope: "named", org_names: ["3200"] };
    await f.call("metric_availability", input);
    for (const change of [
      { metric_refs: ["k1"] }, { org_names: ["3201"] }, { page: 2 }, { page_size: 6 },
      { start: "2026-04-29", end: "2026-04-29" },
    ]) await f.call("metric_availability", { ...input, ...change });
    f.messages.push({ role: "user", content: "再查一次", timestamp: 1 });
    await f.call("metric_availability", input);
    expect(f.backend.dataAvailability).toHaveBeenCalledTimes(7);
    expect(f.backend.dataAvailability.mock.calls.map(([spec]) => spec.match)).toEqual(Array(7).fill("any"));
  });

  it("覆盖复用仍执行机构核验，失败和取消不回放旧结果", async () => {
    const f = fixture();
    await discoverBoth(f);
    const input = { metric_refs: ["k1"], scope: "named", org_names: ["3200"] };
    f.backend.dataAvailability.mockRejectedValueOnce(new BackendApiError(503, "暂不可用", "UNAVAILABLE"));
    await expect(f.call("metric_availability", input)).rejects.toMatchObject({ status: 503 });
    await f.call("metric_availability", input);
    expect(f.backend.dataAvailability).toHaveBeenCalledTimes(2);
    f.resolveOrganizations.mockRejectedValueOnce(new BackendApiError(403, "无权", "FORBIDDEN"));
    await expect(f.call("metric_availability", input)).rejects.toMatchObject({ status: 403 });
    const controller = new AbortController();
    controller.abort();
    await expect(runTool(createInquiryQueryTools().find(tool => tool.name === "metric_availability")!,
      input, f.request, withAbortSignal(controller.signal, BACKGROUND_CONTEXT))).rejects.toThrow();
  });

  it("日期覆盖省略范围时发现全部实际日期，但不改变后续问数的原统计日", async () => {
    const prior = priorBatch("M1", "2026-08-31");
    if (prior.role === "toolResult")
      prior.details = evidence({
        execution_turn_id: "previous-op",
        analysis_date: undefined,
        org_codes: ["3209"],
        date_selection: "exact",
        requested_start: "2026-08-31",
        requested_end: "2026-08-31",
        actual_dates: [],
        evidence_items: [],
      });
    const f = fixture([prior, { role: "user", content: "这天有数据吗", timestamp: 1 }]);
    await discoverBoth(f);
    await f.call("metric_availability", {
      metric_refs: ["k1"],
      scope: "named",
      org_names: ["3209"],
    });
    const spec = f.backend.dataAvailability.mock.calls[0]![0];
    expect(spec.org_codes).toEqual(["3209"]);
    expect(spec).not.toHaveProperty("start");
    expect(spec).not.toHaveProperty("end");
    await f.call("metric_query", query);
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      date_selection: "exact",
      start: "2026-08-31",
      end: "2026-08-31",
    });
  });

  it("首次覆盖发现无需猜日期；模型视图保留日期证据而不重复机构清单", async () => {
    const f = fixture();
    await discoverBoth(f);
    const orgNames = Array.from({ length: 60 }, (_, index) => `完整机构${index}`);
    f.backend.dataAvailability.mockImplementationOnce((spec) =>
      Promise.resolve({
        status: "succeeded",
        request: spec,
        mode: "dates",
        metric_count: 1,
        org_count: 60,
        org_names: orgNames,
        metric_names: ["测试余额"],
        groups: [
          {
            date_count: 2,
            earliest: "2026-04-28",
            latest: "2026-04-29",
            dates: ["2026-04-29"],
            has_more: true,
          },
        ],
        page: 1,
        page_size: 12,
        has_more: true,
        notice: "有记录不代表数值有效。",
      }),
    );
    const result = await f.call("metric_availability", { metric_refs: ["k1"], scope: "all_banks" });
    const view: unknown = JSON.parse(result.content[0].text);
    expect(view).toMatchObject({
      status: "succeeded",
      metric_names: ["测试余额"],
      org_count: 60,
      request: { start: null, end: null },
      groups: [{ date_count: 2, latest: "2026-04-29", has_more: true }],
      page: 1,
    });
    expect(JSON.stringify(view)).not.toContain("完整机构");
    expect(JSON.stringify(view)).not.toContain("org_codes");
    expect(result.details.org_names).toEqual(orgNames);
    expect(result.details.request).toMatchObject({ org_codes: ["3200", "3201"] });
  });

  it.each([
    {
      metric_refs: ["unbound"],
      scope: "named",
      org_names: ["3200"],
      start: "2026-04-01",
      end: "2026-04-30",
    },
    { metric_refs: ["k1"], scope: "named", org_names: ["3200"], start: "2026-04-01" },
    {
      metric_refs: ["k1"],
      scope: "named",
      org_names: ["3200"],
      start: "2026-04-31",
      end: "2026-05-01",
    },
  ])("日期覆盖拒绝未知指标或不完整范围：%j", async (input) => {
    const f = fixture();
    await discoverBoth(f);
    expect((await f.call("metric_availability", input)).isError).toBe(true);
    expect(f.backend.dataAvailability).not.toHaveBeenCalled();
  });

  it("覆盖查询继承授权集合的实际机构编码，撤权仍由后端拒绝", async () => {
    const f = fixture();
    await discoverBoth(f);
    f.backend.dataAvailability.mockRejectedValueOnce(
      new BackendApiError(403, "无权", "AVAILABILITY_FORBIDDEN"),
    );
    await expect(
      f.call("metric_availability", {
        metric_refs: ["k1"],
        scope: "all_banks",
        start: "2026-04-01",
        end: "2026-04-30",
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(f.backend.dataAvailability.mock.calls[0]![0].org_codes).toEqual(["3200", "3201"]);
  });
  it.each([
    ["k1", "2026-08-27"],
    ["k2", "2026-07-31"],
  ])("按所选%s继承上一回合对应批次的实际日期", async (ref, day) => {
    const f = mixedPrior();
    await discoverBoth(f);
    await f.call("metric_query", { ...query, org_names: ["3209"], metric_refs: [ref] });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      org_codes: ["3209"],
      date_selection: "exact",
      start: day,
      end: day,
    });
  });

  it("变更机构仍沿用所选指标日期；明确日期可覆盖原来的不同期间", async () => {
    const f = mixedPrior();
    await discoverBoth(f);
    await f.call("metric_query", {
      ...query,
      scope: "named",
      org_names: ["测试分行"],
      metric_refs: ["k1"],
    });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      org_codes: ["3201"],
      start: "2026-08-27",
      end: "2026-08-27",
    });
    await f.call("metric_query", { ...query, metric_refs: ["k1", "k2"], date: "7月末" });
    expect(f.backend.analysisExecute.mock.calls[1]![0]).toMatchObject({
      start: "2026-07-31",
      end: "2026-07-31",
    });
  });

  it("多指标期间不同返回可执行的按日期分组，不替用户合并成最新日", async () => {
    const f = mixedPrior();
    await discoverBoth(f);
    const result = await f.call("metric_query", { ...query, metric_refs: ["k1", "k2"] });
    expect(result.details.code).toBe("ANALYSIS_DATE_GROUPS_REQUIRED");
    const content = JSON.parse(result.content[0].text) as { resolution: { date_groups: unknown } };
    expect(content.resolution.date_groups).toEqual([
      { metric_refs: ["k1"], org_codes: ["3200"], date: "2026-08-27" },
      { metric_refs: ["k2"], org_codes: ["3200"], date: "2026-07-31" },
    ]);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query", { ...query, metric_refs: ["k1"] });
    await f.call("metric_query", { ...query, metric_refs: ["k2"] });
    expect(f.backend.analysisExecute.mock.calls[1]![0]).toMatchObject({
      start: "2026-07-31",
      end: "2026-07-31",
    });
  });

  it("显式沿用旧查询机构时，仍按真实DSL恢复实际日期", async () => {
    const f = fixture([
      priorBatch("M1", "2026-08-27"),
      { role: "user", content: "普通查值", timestamp: 0 },
      legacyQuery(),
      { role: "user", content: "同比呢", timestamp: 1 },
    ]);
    await discoverBoth(f);
    await f.call("metric_query", { ...query, org_names: ["3212"] });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      org_codes: ["3212"],
      date_selection: "exact",
      start: "2026-06-30",
      end: "2026-06-30",
    });
  });

  it("旧普通查询条件证据不足时阻断继承，但明确机构和日期仍可查询", async () => {
    const f = fixture([
      priorBatch("M1", "2026-08-27"),
      { role: "user", content: "普通查值", timestamp: 0 },
      legacyQuery({ query_evidence: undefined }),
      { role: "user", content: "同比呢", timestamp: 1 },
    ]);
    await discoverBoth(f);
    const result = await f.call("metric_query", query);
    expect(result.details.code).toBe("ANALYSIS_CONTEXT_UNAVAILABLE");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.call("metric_query", {
      ...query,
      scope: "named",
      org_names: ["测试分行"],
      date: "7月末",
    });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      org_codes: ["3201"],
      start: "2026-07-31",
    });
  });

  it("旧普通查询可从完整事实按指标恢复日期，截断事实不能用于日期继承", async () => {
    const facts = ["M1", "M2"].map((metric_code, index) => ({
      metric_code,
      org_code: "3215",
      date: ["2026-05-31", "2026-06-30"][index],
      value: "100",
      fact_id: `legacy-fact-${index}`,
    }));
    const receipt = legacyQuery({
      query_evidence: undefined,
      facts,
      fact_count: 2,
      facts_truncated: false,
    });
    const f = fixture([receipt, { role: "user", content: "余额同比呢", timestamp: 1 }]);
    await discoverBoth(f);
    await f.call("metric_query", { ...query, org_names: ["3215"] });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      org_codes: ["3215"],
      start: "2026-05-31",
      end: "2026-05-31",
    });
    const partial = fixture([
      legacyQuery({ query_evidence: undefined, facts, fact_count: 20, facts_truncated: true }),
      { role: "user", content: "同比呢", timestamp: 1 },
    ]);
    await discoverBoth(partial);
    expect((await partial.call("metric_query", query)).details.code).toBe(
      "ANALYSIS_CONTEXT_UNAVAILABLE",
    );
    expect(partial.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("旧查询正文回执与真实任务身份不一致时不继承其中条件", async () => {
    const f = fixture([
      legacyQuery({ task_id: "different-task" }),
      { role: "user", content: "同比呢", timestamp: 1 },
    ]);
    await discoverBoth(f);
    expect((await f.call("metric_query", query)).details.code).toBe("ANALYSIS_CONTEXT_UNAVAILABLE");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("旧查询用宽范围寻找最新值时继承已确认实际日，真实趋势仍保留区间", async () => {
    for (const trend of [false, true]) {
      const f = fixture([
        legacyQuery({
          query_evidence: {
            logical_dsl: {
              metrics: ["M1"],
              orgs: ["3212"],
              time: { start: "2026-01-01", end: "2026-08-31" },
              ops: trend ? [{ type: "trend" }] : [],
            },
            query_dates: {
              complete: true,
              actual_dates: ["2026-06-30"],
              uniform_date: "2026-06-30",
            },
          },
        }),
        { role: "user", content: "同比呢", timestamp: 1 },
      ]);
      await discoverBoth(f);
      await f.call("metric_query", query);
      expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject(
        trend
          ? { date_selection: "all_in_range", start: "2026-01-01", end: "2026-08-31" }
          : { date_selection: "exact", start: "2026-06-30", end: "2026-06-30" },
      );
    }
  });
  it.each(["普通目标", "旧协议", "已接纳目标"])(
    "%s计划保持原问题，局部目的只说明本次步骤",
    async (protocol) => {
      const f = fixture();
      f.request.originalMessage = "各家农商行近期哪个机构的收益不好？为什么？";
      const purpose = "读取本机构净利润当日值";
      if (protocol === "普通目标") f.request.inquiryTargetContext = { version: 1 };
      if (protocol === "已接纳目标")
        f.request.inquiryAdmission = {
          targets: [
            acceptedTarget({
              sourceQuestion: "读取已确认机构的净利润",
              metrics: { codes: ["M1"], names: ["测试余额"] },
            }),
          ],
          answerReceipts: [],
        };
      await f.call("metric_search", { keywords: ["余额"] });
      await f.call("metric_query", {
        ...query,
        purpose,
        ...(protocol === "普通目标"
          ? {
              target_change: {
                mode: "new",
                topic: "收益对比及原因",
                organizations: { mode: "replace", scope: "all_banks" },
                date: "2026-07-31",
              },
            }
          : {}),
      });
      const expectedQuestion = protocol === "已接纳目标"
        ? "读取已确认机构的净利润"
        : "各家农商行近期哪个机构的收益不好？为什么？";
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        plan: {
          objective: expectedQuestion,
          requirements: [{ id: "q1", question: expectedQuestion }],
          steps: [{ rationale: purpose }],
        },
        calculation_context: {
          scope_id: f.request.operationId,
          user_question: f.request.originalMessage,
        },
      });
    },
  );

  it("同一普通原问的不同指标和方法共用要求，不被后续purpose缩小", async () => {
    const f = fixture();
    f.request.originalMessage = "查看测试余额和测试收入的半年变化";
    f.request.inquiryTargetContext = { version: 1 };
    await discoverBoth(f);
    await f.call("metric_query", {
      ...query,
      purpose: "先读取余额",
      target_change: {
        mode: "new", topic: "余额和收入变化", date: "2026-07-31",
        organizations: { mode: "replace", scope: "named", names: ["3200"] },
      },
    });
    await f.call("metric_query", {
      ...query, purpose: "补查收入同比", metric_refs: ["k2"],
      method: "compare", comparisons: ["yoy"],
    });
    expect(f.backend.analysisExecute.mock.calls.map(([payload]) => payload.plan)).toEqual([
      expect.objectContaining({
        objective: "查看测试余额和测试收入的半年变化",
        requirements: [{ id: "q1", question: "查看测试余额和测试收入的半年变化" }],
        steps: [expect.objectContaining({
          method: "observe", metric_refs: ["signed:M1"], rationale: "先读取余额",
        })],
      }),
      expect.objectContaining({
        objective: "查看测试余额和测试收入的半年变化",
        requirements: [{ id: "q1", question: "查看测试余额和测试收入的半年变化" }],
        steps: [expect.objectContaining({
          method: "compare", metric_refs: ["signed:M2"], comparisons: ["yoy"], rationale: "补查收入同比",
        })],
      }),
    ]);
  });

  it("新回合沿用目标条件时，要求使用新原问而不是旧目标问题", async () => {
    const first = fixture();
    first.request.originalMessage = "查看测试余额";
    first.request.inquiryTargetContext = { version: 1 };
    first.backend.analysisExecute.mockImplementation(({plan}) =>
      Promise.resolve(evidence({plan, execution_mode: "inquiry"})));
    await first.call("metric_search", { keywords: ["余额"] });
    const result = await first.call("metric_query", {
      ...query,
      target_change: {
        mode: "new", topic: "余额", date: "2026-07-31",
        organizations: { mode: "replace", scope: "named", names: ["3200"] },
      },
    });
    const baseline = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)!;
    const next = fixture([...first.messages, { role: "user", content: "再看看同比变化", timestamp: 1 }]);
    next.request.originalMessage = "再看看同比变化";
    next.request.operationId = "op-2";
    next.request.inquiryTargetContext = { version: 1, baseline };
    await next.call("metric_query", {
      ...query, purpose: "读取上年同期", method: "compare", comparisons: ["yoy"],
      target_change: { mode: "continue", base_ref: baseline.ref },
    });
    expect(next.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      plan: {
        objective: "再看看同比变化",
        requirements: [{ id: "q1", question: "再看看同比变化" }],
        steps: [{ rationale: "读取上年同期", method: "compare" }],
      },
      calculation_context: { scope_id: "op-2", user_question: "再看看同比变化" },
    });
  });

  it("恢复同轮时原问为空则连续沿用当前目标问题", async () => {
    const f = fixture();
    f.request.originalMessage = "查看测试余额的变化";
    f.request.inquiryTargetContext = { version: 1 };
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", {
      ...query,
      target_change: {
        mode: "new", topic: "余额变化", date: "2026-07-31",
        organizations: { mode: "replace", scope: "named", names: ["3200"] },
      },
    });
    f.request.originalMessage = "";
    await f.call("metric_query", { ...query, purpose: "读取变化明细", method: "trend" });
    await f.call("metric_query", {
      ...query, purpose: "读取比较依据", method: "compare", comparisons: ["yoy"],
    });
    expect(f.backend.analysisExecute.mock.calls.at(-1)?.[0]).toMatchObject({
      plan: {
        objective: "查看测试余额的变化",
        requirements: [{ id: "q1", question: "查看测试余额的变化" }],
        steps: [{ rationale: "读取比较依据" }],
      },
      calculation_context: { user_question: "查看测试余额的变化" },
    });
  });

  it("新独立问题缺少原文时不沿用上一轮目标问题", async () => {
    const f = fixture();
    f.request.originalMessage = "";
    f.request.operationId = "op-new";
    f.request.inquiryTargetContext = { version: 1, time_contract: 2, baseline: {
      version: 1, ref: "target:prior", operationId: "op-prior", sourceQuestion: "上一轮贷款质量问题",
      topic: "贷款质量", organizations: { codes: ["3200"], names: ["测试机构"] },
      time: { date_selection: "exact", start: "2026-07-31", end: "2026-07-31" },
    } };
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", { ...query, target_change: {
      mode: "new", topic: "余额", time: { expression: "2026-07-31" },
      organizations: { mode: "replace", scope: "named", names: ["3200"] },
    } });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.sourceQuestion).toBe("");
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({ plan: {
      objective: "读取余额", requirements: [{ id: "q1", question: "读取余额" }],
    } });
  });

  it("旧协议没有原问或目标来源时仍用局部目的", async () => {
    const legacy = fixture();
    legacy.request.originalMessage = "";
    await legacy.call("metric_search", { keywords: ["余额"] });
    await legacy.call("metric_query", query);
    expect(legacy.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      plan: {
        objective: "读取余额",
        requirements: [{ id: "q1", question: "读取余额" }],
      },
    });
  });

  it("长原问保留完整要求，只有计划标题按后端上限缩短", async () => {
    const f = fixture();
    const original = `${"查看测试余额和测试收入的变化及其对应期间。".repeat(30)}最后比较两项变化。`;
    f.request.originalMessage = original;
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", query);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      plan: {
        objective: original.slice(0, 500),
        requirements: [{ id: "q1", question: original }],
        steps: [{ rationale: "读取余额" }],
      },
    });
  });

  it("uses catalog signatures and governed execution without frame or semantic plan services", async () => {
    const f = fixture();
    await f.call("metric_search", { keywords: ["余额"] });
    const result = await f.call("metric_query", query);
    const payload = f.backend.analysisExecute.mock.calls[0]![0] as {
      execution_mode: string;
      plan: { steps: unknown[]; requirements: unknown[] };
      org_codes: string[];
      date_selection: string;
      calculation_context: unknown;
    };
    expect(payload.execution_mode).toBe("inquiry");
    expect(payload.plan.steps).toEqual([
      expect.objectContaining({ method: "observe", metric_refs: ["signed:M1"] }),
    ]);
    expect(payload.plan.requirements).toEqual([{ id: "q1", question: "查询测试余额和测试利润" }]);
    expect(payload.org_codes).toEqual(["3200"]);
    expect(payload.date_selection).toBe("latest_snapshot");
    expect(payload.calculation_context).toEqual({
      scope_id: "op-1",
      user_question: f.request.originalMessage,
    });
    expect(result.details).toMatchObject({
      kind: "analysis_evidence",
      execution_turn_id: "op-1",
      run_ref: "analysis:one",
    });
    expect(f.request.frames).toBeUndefined();
  });

  it.each([
    {method: "compare", fields: ["method", "comparisons"]},
    {method: "structure", fields: ["method", "relation_id"]},
  ])("方法参数拒绝声明负责纠错的字段：$method", async ({method, fields}) => {
    const f = fixture();
    await f.call("metric_search", {keywords: ["余额"]});
    const result = await f.call("metric_query", {...query, method});
    expect(result.details).toMatchObject({code: "ANALYSIS_METHOD_INVALID", correction_fields: fields});
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("覆盖区间拒绝只要求修正日期条件", async () => {
    const f = fixture();
    await f.call("metric_search", {keywords: ["余额"]});
    const result = await f.call("metric_availability", {metric_refs: ["k1"], scope: "named",
      org_names: ["3200"], start: "2026-08-01"});
    expect(result.details).toMatchObject({code: "AVAILABILITY_DATE_REQUIRED", correction_fields: ["start", "end"]});
    expect(f.backend.dataAvailability).not.toHaveBeenCalled();
  });

  it("rejects unbound references before backend execution", async () => {
    const f = fixture();
    const result = await f.call("metric_query", { ...query, metric_refs: ["guessed-signature"] });
    expect(result.isError).toBe(true);
    expect(result.details.code).toBe("ANALYSIS_BINDING_INVALID");
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("preserves backend permission and authentication failures", async () => {
    const f = fixture();
    await f.call("metric_search", { keywords: ["余额"] });
    f.backend.analysisExecute.mockRejectedValueOnce(
      new BackendApiError(403, "无权", "ANALYSIS_FORBIDDEN"),
    );
    await expect(f.call("metric_query", query)).rejects.toMatchObject({ status: 403 });
  });

  it("reuses repeated execution and does not register another evidence source", async () => {
    const f = fixture();
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", query);
    const result = await f.call("metric_query", { ...query, purpose: "再次确认余额" });
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    expect(result.details).toMatchObject({
      reused: true,
      evidence_ref: "e1",
      source_metric_codes: ["M1"],
      requested_metric_codes: ["M1"],
    });
    expect(businessEvidences(result.details)).toHaveLength(0);
    expect(await f.request.answerEvidence!()).toHaveLength(1);
  });

  it("restores bindings and query identity from real native receipts after restart", async () => {
    const f = fixture();
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", query);
    const restarted = fixture(f.messages);
    restarted.bridge.conversationId = "conv-1";
    const result = await restarted.call("metric_query", query);
    expect(result.details.reused).toBe(true);
    expect(restarted.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("inherits the actual prior date but resolves an explicit changed date", async () => {
    const old = {
      role: "toolResult",
      toolName: "metric_query",
      toolCallId: "old",
      content: [],
      isError: false,
      timestamp: 0,
      details: evidence({ execution_turn_id: "old-op" }),
    } as AgentMessage;
    const f = fixture([old, { role: "user", content: "换一个指标", timestamp: 1 }]);
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", query);
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({
      date_selection: "exact",
      start: "2026-08-27",
      end: "2026-08-27",
    });
    await f.call("metric_query", { ...query, date: "7月末" });
    expect(f.backend.resolveBusinessField).toHaveBeenCalledWith(
      "date",
      ["7月末"],
      expect.anything(),
      undefined,
      expect.objectContaining({ source_question: f.request.originalMessage }),
    );
    expect(f.backend.analysisExecute.mock.calls[1]![0]).toMatchObject({
      start: "2026-07-31",
      end: "2026-07-31",
    });
  });

  it("补查新指标由模型明确选择已有期间，不由执行层决定跨指标继承", async () => {
    const f = fixture();
    f.backend.analysisCatalog.mockResolvedValueOnce({
      items: [
        descriptor,
        { ...descriptor, code: "M2", name: "测试收入", binding_ref: "signed:M2" },
      ],
      total: 2,
      page: 1,
      page_size: 12,
    });
    f.backend.analysisExecute.mockResolvedValueOnce(
      evidence({
        analysis_date: "2026-07-31",
        actual_dates: ["2026-07-31"],
        evidence_items: [
          {
            ref: "first",
            type: "fact",
            metric_code: "M1",
            org_code: "3200",
            date: "2026-07-31",
            value: "100",
            unit: "元",
            display: "100元",
          },
        ],
      }),
    );
    await f.call("metric_search", { keywords: ["余额", "收入"] });
    await f.call("metric_query", query);
    expect(
      (await f.call("metric_query", { ...query, metric_refs: ["k2"], purpose: "补查收入" })).details
        .code,
    ).toBe("ANALYSIS_CONTEXT_UNAVAILABLE");
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    await f.call("metric_query", {
      ...query,
      metric_refs: ["k2"],
      purpose: "补查同期间收入",
      date: "2026-07-31",
    });
    expect(f.backend.analysisExecute.mock.calls[1]![0]).toMatchObject({
      date_selection: "exact",
      start: "2026-07-31",
      end: "2026-07-31",
    });
  });

  it("resolves named subsets and passes the authoritative cohort fingerprint", async () => {
    const f = fixture();
    await f.call("metric_search", { keywords: ["余额"] });
    await f.call("metric_query", { ...query, scope: "named", org_names: ["测试分行"] });
    expect(f.backend.analysisExecute.mock.calls[0]![0]).toMatchObject({ org_codes: ["3201"] });
    await f.call("metric_query", { ...query, org_names: undefined, scope: "all_banks" });
    expect(f.backend.analysisExecute.mock.calls[1]![0]).toMatchObject({
      org_codes: [],
      organization_scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
      scope_fingerprint: "scope-token",
    });
  });

  it("reads only a real run in this lane, reauthorizes it, and preserves its execution identity", async () => {
    const f = fixture([
      {
        role: "toolResult",
        toolName: "general_analysis",
        toolCallId: "old",
        content: [],
        isError: false,
        timestamp: 0,
        details: evidence({ scope_id: "old-scope", execution_turn_id: "old-op" }),
      },
      { role: "user", content: "解释刚才的结果", timestamp: 1 },
    ]);
    f.bridge.conversationId = "conv-1";
    f.backend.analysisEvidence.mockResolvedValueOnce(evidence({ scope_id: "old-scope" }));
    const rejected = await f.call("analysis_read", { run_ref: "analysis:another-lane" });
    expect(rejected.isError).toBe(true);
    expect(f.backend.analysisEvidence).not.toHaveBeenCalled();
    const result = await f.call("analysis_read", { run_ref: "analysis:one" });
    expect(f.backend.analysisEvidence).toHaveBeenCalledWith(
      "analysis:one",
      "conv-1",
      expect.anything(),
    );
    expect(result.details).toMatchObject({
      scope_id: "old-scope",
      execution_turn_id: "old-op",
      result_reused: true,
    });
  });
  it("历史投影接受的嵌套旧查询回执在执行层使用同一期间", async () => {
    const original = legacyQuery();
    if (original.role !== "toolResult") throw new Error("isolated receipt missing");
    const payload: unknown = JSON.parse(
      original.content
        .filter((item) => item.type === "text")
        .map((item) => item.text)
        .join(""),
    );
    const nested = {
      ...original,
      content: [{ type: "text" as const, text: JSON.stringify({ payloads: [payload] }) }],
    };
    const f = fixture([nested, { role: "user", content: "继续对比", timestamp: 1 }]);
    await discoverBoth(f);
    const result = await f.call("metric_query", { ...query, org_names: ["3212"] });
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      org_codes: ["3212"],
      date_selection: "exact",
      start: "2026-06-30",
      end: "2026-06-30",
    });
  });
});


it("同批正式检索按关键词保留成功结果，服务失败不给空目录签发回执", async () => {
  const f = fixture();
  f.backend.analysisCatalog.mockRejectedValueOnce(new BackendApiError(503, "失败"));
  const mixed = await f.call("metric_search", {keywords: ["甲", "乙"]});
  expect(mixed.details.status).toBe("succeeded");
  const view = JSON.parse(mixed.content[0].text);
  expect(view.results[0]).toMatchObject({keyword: "甲", error_code: "ANALYSIS_CATALOG_UNAVAILABLE"});
  expect(view.results[0].total).toBeUndefined();
  expect(view.results[1].matches).toHaveLength(1);
  f.backend.analysisCatalog.mockRejectedValueOnce(new BackendApiError(500, "失败"));
  const failed = await f.call("metric_search", {keywords: ["丙"]});
  expect(failed).toMatchObject({isError: true, details: {code: "ANALYSIS_CATALOG_UNAVAILABLE"}});
});

describe("排名中的关注机构和比较样本", () => {
  it.each(["continue", "update", "mixed", "rank-change", "other", "same"])(
    "排名追问只在比较对象和要求一致时直接沿用上轮目标 %s", async variant => {
    const f = fixture();
    const mode = variant === "update" ? "update" : "continue";
    const comparison = {metric_code:"M1",comparisons:["yoy" as const]};
    const other = {metric_code:"M2",ranking:true};
    const goals = variant === "mixed" ? [comparison, other] : variant === "rank-change" ? [{...comparison,ranking:true}]
      : variant === "other" ? [other] : variant === "same" ? [{metric_code:"M1",ranking:true}] : [comparison];
    const baseline = {version:1 as const, ref:"prior", operationId:"prior-op", topic:"余额",
      sourceQuestion:"余额和较同期的变化", organizations:{codes:["3200"], names:["甲"]},
      required_metrics:goals,
      time:{date_selection:"exact", start:"2026-07-31", end:"2026-07-31"}};
    f.request.inquiryTargetContext = {version:1, time_contract:3, baseline};
    f.request.originalMessage = "只看它在同业中的位置";
    f.backend.resolveOrganizationScope.mockResolvedValue({status:"resolved", value:{
      codes:["3200","3201"], names:["甲","乙"],
      scope:{kind:"authorized_cohort",cohort:"rural_commercial_banks"}, scope_fingerprint:"two",
    }});
    await f.call("metric_search", {keywords:["余额"]});
    const args = {purpose:"核实名次", method:"ranking", metric_refs:["k1"], scope:"all_banks"};
    const change = {mode, base_ref:baseline.ref, ...(mode === "update" ? {time:{expression:"2026-07-31"}} : {})};
    const ambiguous = await f.call("metric_query", {...args, target_change:change});
    if (variant === "same") {
      expect(ambiguous.isError).not.toBe(true);
      expect(readInquiryTargetSnapshot(ambiguous.details.inquiry_target_snapshot)?.required_metrics).toEqual(goals);
      return;
    }
    expect(ambiguous.details).toMatchObject({code:"INQUIRY_TARGET_INVALID", validation_stage:"target_required_metrics"});
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    const required_metrics = [{metric_code:"M1", ranking:true}];
    const ranked = await f.call("metric_query", {...args, target_change:{mode:"update",base_ref:baseline.ref,required_metrics}});
    expect(ranked.isError).not.toBe(true);
    expect(readInquiryTargetSnapshot(ranked.details.inquiry_target_snapshot)?.required_metrics).toEqual(required_metrics);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
  });
  it("排名只作本轮比较的参照时允许显式保留原要求", async () => {
    const f = fixture();
    const required_metrics = [{metric_code:"M1"}];
    const baseline = {version:1 as const, ref:"prior", operationId:"prior-op",topic:"余额",
      sourceQuestion:"余额",organizations:{codes:["3200"],names:["甲"]}, required_metrics,
      time:{date_selection:"exact",start:"2026-07-31",end:"2026-07-31"}};
    f.request.inquiryTargetContext = {version:1,time_contract:3,baseline};
    f.backend.resolveOrganizationScope.mockResolvedValue({status:"resolved",value:{
      codes:["3200","3201"],names:["甲","乙"],
      scope:{kind:"authorized_cohort",cohort:"rural_commercial_banks"},scope_fingerprint:"two",
    }});
    await f.call("metric_search",{keywords:["余额"]});
    const result = await f.call("metric_query",{method:"ranking",metric_refs:["k1"],scope:"all_banks",
      target_change:{mode:"update",base_ref:baseline.ref,required_metrics}});
    expect(result.isError).not.toBe(true);
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.required_metrics).toEqual(required_metrics);
  });
  it("重复填写单家关注机构时保留已解析目标，不沿用更早名单", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    await f.call("metric_search", {keywords: ["余额"]});
    const result = await f.call("metric_query", {purpose: "查询名次", metric_refs: ["k1"],
      method: "ranking", scope: "named", org_names: ["3200"],
      target_change: {mode: "new", topic: "余额", time: {expression: "2026-07-31"},
        organizations: {mode: "replace", scope: "named", names: ["3200"]}},
    });
    expect(result.details.code).toBe("ANALYSIS_SCOPE_INVALID");
    expect(readInquiryTargetSnapshot(result.details.inquiry_target_snapshot)?.organizations.codes).toEqual(["3200"]);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });
  it.each([undefined, "all_banks"])("授权集合仅含关注机构时交给后端保留原值和样本不足说明 %s", async scope => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    f.backend.resolveOrganizationScope.mockResolvedValue({status: "resolved", value: {
      codes: ["3200"], names: ["甲"],
      scope: {kind: "authorized_cohort", cohort: "rural_commercial_banks"}, scope_fingerprint: "single",
    }});
    await f.call("metric_search", {keywords: ["余额"]});
    const result = await f.call("metric_query", {purpose: "余额名次", metric_refs: ["k1"],
      method: "ranking", ...(scope ? {scope} : {}),
      target_change: {mode: "new", topic: "余额", time: {expression: "2026-07-31"},
        organizations: {mode: "replace", scope: "named", names: ["3200"]}},
    });
    expect(result.isError).not.toBe(true);
    expect(f.backend.analysisExecute).toHaveBeenCalledTimes(1);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      scope_fingerprint: "single", org_codes: [], plan: {steps: [{method: "ranking", top_n: 1}]},
    });
  });
  it.each(["3200", "3201"])("显式授权集合的单一关注机构须与主目标相符 %s", async name => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    f.backend.resolveOrganizationScope.mockResolvedValue({status: "resolved", value: {
      codes: ["3200", "3201"], names: ["甲", "乙"],
      scope: {kind: "authorized_cohort", cohort: "rural_commercial_banks"}, scope_fingerprint: "active",
    }});
    await f.call("metric_search", {keywords: ["余额"]});
    const result = await f.call("metric_query", {purpose: "余额名次", metric_refs: ["k1"],
      method: "ranking", scope: "all_banks", org_names: [name],
      target_change: {mode: "new", topic: "余额", time: {expression: "2026-07-31"},
        organizations: {mode: "replace", scope: "named", names: ["3200"]}},
    });
    if (name === "3201") {
      expect(result.isError).toBe(true);
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    } else {
      expect(result.isError).not.toBe(true);
      expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
        scope_fingerprint: "active", org_codes: [], date_selection: "exact",
        plan: {steps: [{method: "ranking", top_n: 2}]},
      });
    }
  });
});

describe("追问调查设想后变更机构", () => {
  const second = {...descriptor, code: "M2", name: "测试利润", binding_ref: "signed:M2"};
  const metrics = [descriptor, second];
  const day = "2026-07-31";
  const question = "刚才第二项怎么查？换到测试分行先看看利润。";
  const plans = [
    {question: "续存期间是否错配", approach: "按客户核实续作前后的期限。"},
    {question: "利息成本能否解释变化", approach: "按存期对照付息率。"},
  ];
  function batch(org: string, items: typeof metrics, plan: unknown) {
    return evidence({plan, complete: true, execution_mode: "inquiry", org_codes: [org], org_names: [org],
      scope_id: org === "3200" ? "op-1" : "op-2", run_ref: "run-" + org,
      date_selection: "exact", requested_start: day, requested_end: day, actual_dates: [day],
      analysis_date: day, metric_descriptors: items,
      tasks: [{task_id: "task-" + org, result_id: "result-" + org, status: "succeeded"}],
      evidence_items: items.map(item => ({ref: org + "." + item.code, type: "fact", metric_code: item.code,
        metric_name: item.name, org_code: org, org_name: org, date: day, value: "100", unit: "元", display: "100元"})),
    });
  }
  it.each(["default", "explicit", "older", "missing", "later_partial", "later_empty"])(
    "已证实最新日的主查询仍须逐项交付 %s", async variant => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    f.backend.analysisCatalog.mockResolvedValue({items: metrics, total: 2, page: 1, page_size: 12});
    f.request.executionFlow = "inquiry_v1";
    const original = f.backend.dataAvailability.getMockImplementation();
    if (!original) throw Error("fixture");
    f.backend.dataAvailability.mockImplementation(async spec => ({
      ...await original(spec), mode: "overview", metric_count: 2,
      groups: [{scope: "any", latest: variant === "older" ? "2026-08-01" : day,
        dates: [day], earliest: day, date_count: 1, has_more: false}],
    }));
    f.backend.analysisExecute.mockImplementation(({plan}) => {
      const result = batch("3200", metrics, plan);
      return Promise.resolve(variant === "missing" ? {...result, evidence_items: result.evidence_items.slice(0, 1)} : result);
    });
    const metric_refs = ["k1", "k2"];
    await f.call("metric_search", {keywords: ["测试"]});
    f.resolveDate.mockResolvedValueOnce({status: "resolved", value: {preset: "latest"}});
    const probe = await f.call("metric_availability", {metric_refs, target_change: {
      mode: "new", topic: "经营", time: null, selection: "latest",
      ...(variant === "explicit" ? {required_metrics: metrics.map(m => ({metric_code: m.code}))} : {}),
      organizations: {mode: "replace", scope: "named", names: ["3200"]},
    }});
    const target = readInquiryTargetSnapshot(probe.details.inquiry_target_snapshot);
    if (!target) throw Error(String(probe.details.code));
    expect(inquiryTargetCoverage(f.messages, target).complete).toBe(false);
    f.resolveDate.mockResolvedValue({status: "resolved", value: {start: day, end: day}});
    const receipt = await f.call("metric_query", {...query, metric_refs, date: day});
    expect(receipt.isError, String(receipt.details.code)).not.toBe(true);
    if (variant.startsWith("later_")) {
      const date = "2026-08-02";
      f.resolveDate.mockResolvedValue({status: "resolved", value: {start: date, end: date}});
      f.backend.analysisExecute.mockImplementationOnce(({plan}) => Promise.resolve({
        ...batch("3200", metrics, plan), run_ref: "run-later", requested_start: date, requested_end: date,
        analysis_date: date, actual_dates: [date], complete: false,
        evidence_items: variant === "later_empty" ? [] : [{type: "fact", metric_code: "M1", org_code: "3200",
          date, unit: "元", value: "0", display: "0元", ref: "more-recent"}],
      }));
      const later = await f.call("metric_query", {...query, metric_refs, date});
      expect(later.isError, String(later.details.code)).not.toBe(true);
      expect(inquiryTargetCoverage(f.messages, target).complete).toBe(variant === "later_empty");
      return;
    }
    const coverage = inquiryTargetCoverage(f.messages, target);
    if (variant === "older" || variant === "missing") {
      expect(coverage.complete).toBe(false);
      return;
    }
    expect(coverage.complete).toBe(true);
    const required = metrics.map(m => ({metric_code: m.code, org_codes: ["3200"], dates: [day]}));
    expect(coverage.required_observations).toEqual(required);
    const call = vi.fn<BackendClient["analysisReport"]>().mockImplementation(payload => Promise.resolve(
      payload.preview ? {kind: "analysis_report_preview", status: "succeeded", preview_text: "余额"}
        : {kind: "business_report", status: "succeeded", public_answer: "余额", report: {summary: "余额"}}));
    f.request.backend.analysisReport = call;
    const source = currentTurnEvidence(f.messages).find(item => item.evidence.kind === "analysis_evidence");
    if (!source) throw Error("fixture");
    const body = "{{" + source.ref + ".v1}}。";
    await createInquiryReportPreview()(body, f.request);
    await executeInquiryReport({body, charts: []}, f.request);
    await runTool(createPartialAnalysisTool(), {reason: "model_timeout"}, f.request);
    expect(call).toHaveBeenCalledTimes(3);
    for (const [request] of call.mock.calls) {
      expect(request.required_observations, request.preview ? "preview" : request.fallback ? "fallback" : "report")
        .toEqual(required);
    }
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
  });
  it.each(["current", "stale", "refreshed", "reversed", "wrong_role", "wrong_basis", "wrong_metric"])(
    "最新日按目标所指的正式变化证明，不用旧日或基础值代答 %s", async variant => {
      const f = fixture();
      f.request.inquiryTargetContext = {version: 1, time_contract: 3};
      const latest = "2026-08-01";
      const change = {...second, name: "测试余额较同期", value_basis: "较同期", base_metric_code: "M1",
        comparison_period: "yoy"};
      const items = [descriptor, change];
      f.backend.analysisCatalog.mockResolvedValue({items, total: 2, page: 1, page_size: 12});
      await f.call("metric_search", {keywords: ["测试"]});
      const original = f.backend.dataAvailability.getMockImplementation();
      if (!original) throw Error("fixture");
      const availability = (date: string) => f.backend.dataAvailability.mockImplementationOnce(async spec => ({
        ...await original(spec), mode: "overview", metric_count: 1,
        groups: [{scope: "any", latest: date, dates: [date], earliest: date, date_count: 1, has_more: false}],
      }));
      availability(day);
      f.resolveDate.mockResolvedValueOnce({status: "resolved", value: {preset: "latest"}});
      const goal = {metric_code: "M1", comparisons: ["yoy"],
        comparison_role: variant === "wrong_role" ? "rate" : "difference",
        comparison_basis: variant === "wrong_basis" ? "period_values" : "published"};
      const probe = await f.call("metric_availability", {
        metric_refs: [variant === "wrong_metric" ? "M1" : "M2"],
        target_change: {mode: "new", topic: "经营", time: null, selection: "latest",
          required_metrics: [goal], organizations: {mode: "replace", scope: "named", names: ["3200"]}},
      });
      const target = readInquiryTargetSnapshot(probe.details.inquiry_target_snapshot);
      if (!target) throw Error(String(probe.details.code));
      const refreshed = variant === "refreshed" || variant === "reversed";
      if (refreshed) {
        availability(latest);
        await f.call("metric_availability", {metric_refs: ["M2"], page_size: 8});
        expect(f.backend.dataAvailability).toHaveBeenCalledTimes(2);
      }
      const days = refreshed || variant === "stale" ? [day, latest] : [day];
      for (const date of variant === "reversed" ? days.reverse() : days) {
        f.resolveDate.mockResolvedValue({status: "resolved", value: {start: date, end: date}});
        f.backend.analysisExecute.mockImplementationOnce(({plan}) => {
          const result = batch("3200", [change], plan);
          return Promise.resolve({...result, requested_start: date, requested_end: date, actual_dates: [date],
            analysis_date: date, run_ref: "run-" + date, evidence_items: [
              {type: "fact", metric_code: "M2", org_code: "3200", date, unit: "元",
                value: "-3", display: "-3元", ref: "change-" + date},
            ]});
        });
        const receipt = await f.call("metric_query", {...query, date, metric_refs: ["M2"]});
        expect(receipt.isError, String(receipt.details.code)).not.toBe(true);
      }
      const coverage = inquiryTargetCoverage(f.messages, target);
      if (!refreshed && variant !== "current") {
        expect(coverage.complete).toBe(false);
        return;
      }
      expect(coverage).toMatchObject({complete: true, required_observations: [
        {...goal, org_codes: ["3200"], dates: [refreshed ? latest : day]},
      ]});
    },
  );
  async function followup() {
    const first = fixture([{role: "user", content: "看余额和利润", timestamp: 0}]);
    first.request.inquiryTargetContext = {version: 1};
    first.backend.analysisCatalog.mockResolvedValue({items: metrics, total: 2, page: 1, page_size: 12});
    first.backend.analysisExecute.mockImplementation(({plan}) => Promise.resolve(batch("3200", metrics, plan)));
    await first.call("metric_search", {keywords: ["测试"]});
    const receipt = await first.call("metric_query", {...query, metric_refs: ["k1", "k2"],
      target_change: {mode: "new", topic: "经营", date: day,
        organizations: {mode: "replace", scope: "named", names: ["3200"]}}});
    const baseline = readInquiryTargetSnapshot(receipt.details.inquiry_target_snapshot);
    if (!baseline) throw Error(String(receipt.details.code));
    const answer: AgentMessage = {role: "toolResult", toolName: "analysis_answer", toolCallId: "answer",
      timestamp: 1, content: [], isError: false, details: {
        kind: "business_report", status: "succeeded", public_answer: "已查到两项。", run_refs: ["run-3200"],
        org_codes: ["3200"], tasks: [], report: {
          body_evidence: [{paragraph: 1, evidence_refs: ["3200.M1", "3200.M2"]}],
          investigations: plans.map((item, index) => ({...item, evidence_refs: ["3200.M" + (index + 1)],
            scope: "测试机构", purpose: "hypothesis", status: "unverified"})),
        },
      }};
    const next = fixture([...first.messages,
      {role: "assistant", content: [{type: "toolCall", id: "answer", name: "analysis_answer", arguments: {}}],
        api: "openai-completions", provider: "isolated", model: "isolated", timestamp: 1, stopReason: "toolUse",
        usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}}},
      answer, {role: "user", content: question, timestamp: 2}]);
    next.request.operationId = "op-2";
    next.request.originalMessage = question;
    next.request.executionFlow = "inquiry_v1";
    next.request.inquiryTargetContext = {version: 1, baseline};
    next.bridge.conversationId = "conv-1";
    const check = vi.fn(() => Promise.resolve({task_id: "task-3200", conversation_id: "conv-1",
      status: "SUCCEEDED", result: {result_id: "result-3200"}}));
    Object.assign(next.backend, {getTask: check});
    next.backend.analysisEvidence.mockResolvedValue(batch("3200", metrics, receipt.details.plan));
    next.backend.analysisExecute.mockImplementation(({plan}) => Promise.resolve(batch("3201", [second], plan)));
    next.backend.analysisCatalog.mockResolvedValue({items: metrics, total: 2, page: 1, page_size: 12});
    const lookup = () => next.call("analysis_read", {run_ref: "run-3200"});
    const ask = async (ref: string) => {
      await next.call("metric_search", {keywords: ["测试"]});
      const result = await next.call("metric_query", {purpose: "核对利润", method: "observe", metric_refs: [ref],
        target_change: {mode: "update", base_ref: baseline.ref,
          organizations: {mode: "replace", scope: "named", names: ["测试分行"]}}});
      const target = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
      if (!target) throw Error(String(result.details.code));
      return target;
    };
    return {...next, lookup, ask, check};
  }
  it.each(["before", "after", "none", "code"])("重读先后不增加新机构的指标 %s", async when => {
    const f = await followup();
    const context = await prepareInquiryHistory(f.request, f.messages);
    expect(context.referenceContext[0]).toMatchObject({unverified_investigations: {items: [
      {position: 1, ...plans[0]}, {position: 2, ...plans[1]},
    ]}});
    expect(comparisonHistory.getPriorComparisonConclusions(f.request)).toEqual([]);
    if (when === "before" || when === "code") await f.lookup();
    const target = await f.ask(when === "code" ? "M2" : "k2");
    if (when === "after") await f.lookup();
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({
      org_codes: ["3201"], plan: {steps: [{metric_refs: [second.binding_ref]}]},
    });
    expect(inquiryTargetCoverage(f.messages, target)).toMatchObject({complete: true,
      required_observations: [{metric_code: "M2", org_codes: ["3201"]}], missing_queries: []});
    const call = vi.fn<BackendClient["analysisReport"]>().mockImplementation(payload => Promise.resolve(
      payload.preview ? {kind: "analysis_report_preview", status: "succeeded", preview_text: "当期取值"}
        : {kind: "business_report", status: "succeeded", public_answer: "当期取值", report: {summary: "当期取值"}}));
    f.request.backend.analysisReport = call;
    const body = when === "before" || when === "code" ? "{{e2.v1}}。" : "{{e1.v1}}。";
    await createInquiryReportPreview()(body, f.request);
    await executeInquiryReport({body, charts: []}, f.request);
    await executeInquiryReport({body, charts: []}, f.request, undefined, true, undefined, true);
    await runTool(createPartialAnalysisTool(), {reason: "model_timeout"}, f.request);
    expect(call).toHaveBeenCalledTimes(4);
    for (const [payload] of call.mock.calls) {
      expect(payload.required_observations).toEqual([{metric_code: "M2", org_codes: ["3201"], dates: [day]}]);
      expect(payload).not.toHaveProperty("attribution_goal");
      expect(JSON.stringify(payload)).not.toMatch(/付息率|续作前后/u);
    }
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
  });

  it.each(["before", "after", "only"])("第三轮只能承接本轮实际受理的目标，重读 %s", async when => {
    const f = await followup();
    if (when === "before") await f.lookup();
    const target = when === "only" ? undefined : await f.ask("k2");
    if (when !== "before") await f.lookup();
    const assistant = f.messages.find(m => m.role === "assistant");
    if (!assistant) throw new Error("缺少前轮工具调用");
    const next = fixture([...f.messages, {...assistant, content: [{type: "text", text: "已完成。"}]},
      {role: "user", content: "接着上一个问题", timestamp: 3}]);
    next.request.operationId = "op-3";
    next.bridge.conversationId = "conv-1";
    Object.assign(next.backend, {getTask: (id: string) => Promise.resolve({
      task_id: id, conversation_id: "conv-1", status: "SUCCEEDED",
      result: {result_id: id.replace("task-", "result-")},
    })});
    const history = await prepareInquiryHistory(next.request, next.messages);
    expect(history.referenceContext).toHaveLength(2);
    expect(history.referenceContext.at(-1)?.sources).toContainEqual(
      expect.objectContaining({run_ref: "run-3200"}));
    if (target) expect(history.referenceContext.at(-1)?.accepted_target).toMatchObject({ref: target.ref});
    else expect(history.referenceContext.at(-1)).not.toHaveProperty("accepted_target");
  });

  it.each([403, 504])("上一轮核验异常 %s 后新轮换机构独立取值", async status => {
    const f = await followup();
    const failure = new BackendApiError(status, "测试历史暂不可用", "ISOLATED_HISTORY_ERROR");
    f.check.mockRejectedValueOnce(failure);
    const load = prepareInquiryHistory(f.request, f.messages);
    if (status === 403) expect((await load).referenceContext).toEqual([]);
    else await expect(load).rejects.toBe(failure);
    expect(comparisonHistory.getPriorComparisonConclusions(f.request)).toEqual([]);
    f.backend.analysisEvidence.mockRejectedValueOnce(failure);
    await expect(f.lookup()).rejects.toBe(failure);
    expect(currentTurnEvidence(f.messages)).toHaveLength(0);
    const target = await f.ask("k2");
    expect(inquiryTargetCoverage(f.messages, target)).toMatchObject({
      complete: true, required_observations: [{metric_code: "M2", org_codes: ["3201"]}],
    });
    expect(f.backend.analysisExecute).toHaveBeenCalledOnce();
  });
});

describe("只问记录日期时的独立交付", () => {
  async function answerDates(input: unknown, request: Parameters<typeof runTool>[2]) {
    const result: unknown = await runTool(createInquiryReportTool(),input,request);
    if (!result || typeof result !== "object" || !("details" in result) || !("content" in result))
      throw new Error("日期覆盖答复缺少工具回执");
    return result;
  }

  async function ask(options: {
    empty?: boolean; more?: boolean; mixed?: boolean; auxiliary?: boolean; foreign?: boolean;
    start?: string; end?: string; missing?: boolean; comparison?: boolean; independent?: boolean;
  } = {}) {
    const question = "测试余额在哪些日子有记录？";
    const f = fixture([{role:"user",content:question,timestamp:0}]);
    f.request.originalMessage = question;
    f.request.inquiryTargetContext = {version:1};
    f.resolveDate.mockResolvedValue({status:"resolved",value:{preset:"latest"}});
    const dates = options.empty ? [] : ["2026-04-29","2026-04-28"];
    f.backend.dataAvailability.mockImplementation(spec => Promise.resolve({
      status:"succeeded", request:options.foreign ? {...spec, org_codes:["other"]} : spec, mode:"overview", metric_count:1, org_count:1, org_names:["测试分行"],
      metric_names:["测试余额"], notice:"不保证数值", page:1, page_size:12, has_more:!!options.more,
      groups:[{scope:"any",date_count:dates.length, dates, earliest:dates.at(-1) ?? null,
        latest:dates[0] ?? null, has_more:!!options.more}],
    }));
    await f.call("metric_search", {keywords:["测试余额"]});
    const target_change = {mode:"new",topic:"日期", organizations:{mode:"replace",scope:"named",names:["测试分行"]},
      selection:"latest",time:null,required_metrics: [
        {metric_code:"M1", ...(options.comparison ? {comparisons:["mom"]} : {})},
        ...(options.missing ? [{metric_code:"M2"}] : []),
      ]};
    if (options.mixed) await f.call("metric_query", {purpose:"查询",metric_refs:["M1"],method:"observe",target_change});
    const receipt = await f.call("metric_availability", {
      metric_refs:["M1"], ...(!options.mixed ? {target_change} : {}),
      ...(options.auxiliary ? {} : {record_dates_only:true}),
      ...(options.independent ? {independent:true} : {}),
      ...(options.start ? {start:options.start,end:options.end} : {}),
    });
    const answer = createInquiryReportTool();
    const visible = inquiryPayload({tools:[{name:answer.name,parameters:answer.parameters},{name:CONVERSATION_REPLY}]},
      f.messages,true,"native",f.request).tools;
    const deliver = (input: unknown = {record_dates:"list"}) => answerDates(input,f.request);
    return {...f,receipt,visible,deliver};
  }

  it("按本轮主范围列出实际记录日期，保留来源和授权范围，不能推断值有效", async () => {
    const f = await ask();
    expect(f.receipt.isError, JSON.stringify(f.receipt.content)).not.toBe(true);
    const tools: unknown[] = Array.isArray(f.visible) ? f.visible : [];
    const answerTool = tools.find(item => item && typeof item === "object" && "name" in item &&
      item.name === "analysis_answer");
    expect(answerTool).toMatchObject({parameters:{required:["record_dates"]}});
    const result = await f.deliver();
    expect(result).toMatchObject({terminate:true,details:{kind:"runtime_delivery",outcome:"result",
      source_call_ids:["call-2"],history_sources:{tasks:[],organizationScopes:[["3201"]]}}});
    const answer=JSON.stringify(result.content);
    for (const part of ["测试分行","测试余额","2026-04-29","2026-04-28","有效"]) expect(answer).toContain(part);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it.each([{}, {more:true}, {foreign:true}, {mixed:true}])(
    "补声明只问记录日期需回到本轮完整原回执，且保留原工具来源 %j", async options => {
      const f = await ask({...options,auxiliary:true});
      const repeat = await f.call("metric_availability",{metric_refs:["M1"],record_dates_only:true});
      expect(repeat.details.reused).toBe(true);
      const result = await f.deliver();
      if (Object.keys(options).length) expect(result.details).not.toMatchObject({outcome:"result"});
      else expect(result.details).toMatchObject({outcome:"result",source_call_ids:["call-2"]});
      expect(f.backend.dataAvailability).toHaveBeenCalledTimes(1);
    });

  it("先问日期后改作辅助核查，不能沿用上一次只问日期的声明",async()=>{
    const f = await ask();
    await f.call("metric_availability",{metric_refs:["M1"]});
    expect((await f.deliver()).details).not.toMatchObject({outcome:"result"});
  });

  it("限定区间查空只交代该范围，不推断全历史缺失或余额为零",async()=>{
    const f=await ask({empty:true,start:"2026-02-01",end:"2026-02-28"});
    const result=await f.deliver({record_dates:"range"});
    expect(result.details).toMatchObject({outcome:"result"});
    const answer=JSON.stringify(result.content);
    for(const part of ["2026-02-01","2026-02-28","记录"])expect(answer).toContain(part);
    expect(answer).not.toContain("全部历史");
  });

  it.each([{auxiliary:true},{mixed:true},{missing:true},{more:true},{comparison:true},{independent:true},{foreign:true}])(
    "不能把辅助取证、混合问题、部分或其他范围当作完整日期答复 %j", async options=>{
      const f=await ask(options);
      expect((await f.deliver()).details).not.toMatchObject({outcome:"result"});
    });

  it.each([false,true])("先核对部分日期然后补齐全部目标时，前一轮范围是否相同 %s",async same=>{
    const question="刚才这两项历史上有没有记录？";
    const f=fixture([{role:"user",content:question,timestamp:0}]);
    f.request.originalMessage=question;
    f.request.inquiryTargetContext={version:1};
    f.resolveDate.mockResolvedValue({status:"resolved",value:{preset:"latest"}});
    f.backend.analysisCatalog.mockResolvedValue({items:[descriptor,secondDescriptor],total:2});
    f.backend.dataAvailability.mockImplementation(spec=>Promise.resolve({
      status:"succeeded",request:spec,mode:"overview",metric_count:spec.metric_codes?.length ?? 0,org_count:1,
      org_names:["测试分行"],metric_names:spec.metric_codes?.length===1 ? ["测试余额"] : ["测试余额","测试费用"],
      groups:[{scope:"any",date_count:0,dates:[],earliest:null,latest:null,has_more:false}],
      notice:"有记录不等于有数值", page:1,page_size:12,has_more:false,
    }));
    await f.call("metric_search",{keywords:["余额","费用"]});
    const first=await f.call("metric_availability",{metric_refs:["M1"],target_change:{
      mode:"new",topic:"覆盖",organizations:{mode:"replace",scope:"named",names:["测试分行"]},
      selection:"latest",time:null,required_metrics:[{metric_code:"M1"},{metric_code:"M2"}],
    },...(same?{}:{start:"2026-02-01",end:"2026-02-28"})});
    expect(first.isError).not.toBe(true);
    const missing=await f.call("metric_availability",{metric_refs:["M1"],record_dates_only:true});
    expect(missing.details.code).toBe("AVAILABILITY_TARGET_INCOMPLETE");
    const all=await f.call("metric_availability",{metric_refs:["M1","M2"],record_dates_only:true});
    expect(all.isError).not.toBe(true);
    const answer=await answerDates({record_dates:"range"},f.request);
    if (same) expect(answer.details).toMatchObject({outcome:"result",source_call_ids:["call-4"]});
    else expect(answer.details).not.toMatchObject({outcome:"result"});
  });

  it("错轮和夹带正文不能走日期交付",async()=>{
    const f=await ask();
    expect((await f.deliver({record_dates:"list",body:"附加未经验证的数值"})).details).not.toMatchObject({outcome:"result"});
    f.request.timeOverride = {start:"2026-01-01",end:"2026-01-01"};
    expect((await f.deliver()).details).not.toMatchObject({outcome:"result"});
    delete f.request.timeOverride;
    f.request.operationId="other";
    expect((await f.deliver()).details).not.toMatchObject({outcome:"result"});
  });
});

describe("从已发布筛选结果继续查数",()=>{
  const base = {version:1 as const,ref:"target:prev",operationId:"prev",topic:"筛选",sourceQuestion:"按条件筛机构",
    organizations:{codes:["A","B","C","D"],names:["甲","乙","丙","丁"]},
    time:{date_selection:"exact",start:"2026-07-31",end:"2026-07-31"}};
  async function previous(variant="valid"){
    const f=fixture();
    const baseline = variant === "declared" ? {...base, required_metrics:[{metric_code:"M1"}, {metric_code:"M2"}]} : base;
    f.request.inquiryTargetContext={version:1,baseline,time_contract:3};
    const date=base.time.start;
    const matched=variant==="zero"?[]:variant==="single"?["A"]:variant==="foreign"?["A","X"]:["A","C"];
    const result={type:"filter",step_id:"s1",ref:"j1",date,covered_org_codes:["A","B","C"],
      missing_org_codes:["D"],matched_org_codes:matched,count:matched.length};
    const source=evidence({execution_turn_id:"prev",scope_id:"prev",org_codes:base.organizations.codes,
      org_names:base.organizations.names,inquiry_target_snapshot:baseline,analysis_date:date,
      inquiry_scope:base.organizations,inquiry_date:base.time,
      plan:{steps:[{method:"filter",id:"s1"}]}, observations:variant==="multiple"?[result,{...result,ref:"j2"}]:[result],
      tasks:[{task_id:"prev-1",status:"succeeded",truncated:variant==="truncated"}],
      evidence_items:[{type:"observation",judgment_kind:"filter",ref:"j1",date,step_ids:["s1"]},
        {type:"observation",judgment_kind:"filter",ref:"j2",date,step_ids:["s1"]}],
    });
    const report={kind:"business_report",status:"succeeded",public_answer:"已交付",run_refs:[source.run_ref],
      execution_turn_id:"prev",target_coverage:{target_ref:base.ref},
      report:{body_evidence:[{evidence_refs:variant==="uncited"?[]:["j1","j2"]}]}};
    const history:AgentMessage[]=[source,report].map((details,index)=>({
      role:"toolResult",toolName:index?"analysis_answer":"metric_query",toolCallId:String(index),
      content:[],details,isError:false,timestamp:index,
    }));
    comparisonHistory.preparePreviousAnswerReferences(f.request,history,"已交付",variant==="revoked"?[]:[source]);
    await f.call("metric_search",{keywords:["余额"]});
    const query=(fields:Record<string,unknown>={})=>f.call("metric_query",{purpose:"在上次筛出的机构内比较",
      method:"ranking",metric_refs:["M1"],top_n:1,target_change:{mode:"continue",base_ref:base.ref,...fields}});
    return {...f,query};
  }
  it("仅沿用有完整来源的唯一命中名单，缺数的机构和已排除对象均不入榜，按本轮权限重验",async()=>{
    const f=await previous();
    const result=await f.query({filter_scope:"matched"});
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(f.resolveOrganizations).toHaveBeenCalledWith(["A","C"]);
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({org_codes:["A","C"]});
    expect(result.details).toHaveProperty("inquiry_target_snapshot.organizations.codes",["A","C"]);
  });

  it("沿用命中名单查名次时，上一轮的门槛指标不再是这次要逐行展示的值", async()=>{
    const f=await previous("declared");
    const result=await f.query({filter_scope:"matched"});
    expect(result.isError).not.toBe(true);
    const snapshot = readInquiryTargetSnapshot(result.details.inquiry_target_snapshot);
    if (!snapshot) throw Error("未接纳新查询");
    expect(snapshot.organizations.codes).toEqual(["A","C"]);
    expect(snapshot.required_metrics?.map(item => item.metric_code) ?? []).not.toContain("M2");
  });

  it("无法恢复获授权名单时不能把同一目标的原查询范围拿来排名", async()=>{
    const f=await previous("revoked");
    expect((await f.query()).isError).toBe(true);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it("追问从哪一批排名未明确时不能自动放大，明确从全部参筛机构排名则沿用原范围",async()=>{
    const f=await previous();
    expect((await f.query()).isError).toBe(true);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    await f.query({filter_scope:"searched"});
    expect(f.backend.analysisExecute.mock.calls[0]?.[0]).toMatchObject({org_codes:base.organizations.codes});
  });

  it.each(["matched","searched","ambiguous","revoked"])("核对记录日期也要保留筛选成员 %s", async variant=>{
    const f=await previous(variant);
    const scope=variant==="matched" || variant==="searched" ? {filter_scope:variant} : {};
    const result=await f.call("metric_availability",{metric_refs:["M1"],record_dates_only:true,
      start:base.time.start,end:base.time.end,target_change:{mode:"continue",base_ref:base.ref,...scope}});
    if (variant==="ambiguous" || variant==="revoked"){
      expect(result.isError).toBe(true);
      expect(f.backend.dataAvailability).not.toHaveBeenCalled();
    } else {
      expect(f.backend.dataAvailability.mock.calls[0]?.[0].org_codes).toEqual(
        variant==="matched" ? ["A","C"] : base.organizations.codes);
    }
  });

  it("上轮确认零命中后仅在命中集合排名，沿用获授权的空集合并提示未覆盖部分", async()=>{
    const f=await previous("zero");
    f.request.replyHistorySources={tasks:[{task_id:"prev-1",result_id:"result-1"}],organizationScopes:[base.organizations.codes]};
    const result=await f.query({filter_scope:"matched"});
    expect(result.isError).not.toBe(true);
    expect(result.terminate).toBe(true);
    expect(result.details).toMatchObject({kind:"runtime_delivery",outcome:"result",
      history_sources:{tasks:[{task_id:"prev-1"}],organizationScopes:[base.organizations.codes]}});
    expect(result.content[0].text).toContain("2026-07-31");
    expect(result.content[0].text).toContain("1家");
    expect(result.content[0].text).not.toMatch(/甲|乙|丙|丁/);
    expect(f.backend.analysisExecute).not.toHaveBeenCalled();
  });

  it.each(["zero","single","multiple","truncated","uncited","revoked","foreign","scopeChanged"])(
    "无法从已发布命中机构核实名次时停止，不默认全体 %s",async variant=>{
      const f=await previous(variant);
      if (variant==="scopeChanged") f.resolveOrganizations.mockResolvedValue({status:"resolved",value:{codes:["A"],names:["甲"]}});
      const result=await f.query({filter_scope:"matched"});
      expect(result.isError).toBe(true);
      expect(f.backend.analysisExecute).not.toHaveBeenCalled();
    });
});
