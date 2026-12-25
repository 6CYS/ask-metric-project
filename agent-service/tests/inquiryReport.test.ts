import { describe, expect, it, vi } from "vitest";
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type AgentMessage,
} from "@earendil-works/pi-agent-core";
import { BackendApiError, type BackendClient } from "../src/backendClient.js";
import { preparePreviousAnswerReferences } from "../src/inquiry/comparisonConclusions.js";
import { createInquiryAnswerTool, inquiryAnswerAttempts, inquiryPayload } from "../src/inquiry/runtime.js";
import {
  createInquiryReportTool,
  executeInquiryReport,
  createInquiryReportPreview,
} from "../src/inquiry/reportTool.js";
import {
  MAX_INVESTIGATION_CALLS,
  MAX_QUERY_METRICS,
  PLAN_METRIC_LIMIT,
} from "../src/inquiry/limits.js";
import type { InquiryTargetSnapshot } from "../src/inquiry/target.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";

// 隔离工具边界回归；后端桩不用于本地业务运行或真实模型验收。
function source(run = "run-1", operation = "op-1") {
  return {
    kind: "analysis_evidence",
    status: "succeeded",
    run_ref: run,
    scope_id: operation,
    execution_turn_id: operation,
    result_reused: operation !== "op-1",
    analysis_date: "2026-08-27",
    org_codes: ["A", "B", "C"],
    rows: [],
    date_selection: "latest_snapshot",
    requested_start: null as string | null,
    requested_end: null as string | null,
    plan: {
      requirements: [{ id: "q1", question: "哪些机构的利润下降" }],
      steps: [{ id: "s1", answers: ["q1"], method: "observe", metric_refs: ["m1"] }],
    },
    metric_descriptors: [
      { binding_ref: "m1", code: "P", name: "净利润较同期", unit: "元", value_basis: "yoy" },
    ],
    evidence_items: [
      {
        ref: `${run}.f1`,
        type: "fact",
        metric_code: "P",
        metric_name: "净利润较同期",
        org_code: "A",
        org_name: "甲行",
        date: "2026-08-27",
        unit: "元",
        value: "-5.00",
        display: "-5.00元",
      },
      {
        ref: `${run}.f2`,
        type: "fact",
        metric_code: "P",
        metric_name: "净利润较同期",
        org_code: "B",
        org_name: "乙行",
        date: "2026-08-27",
        unit: "元",
        value: "-3.25",
        display: "-3.25元",
      },
      {
        ref: `${run}.f3`,
        type: "fact",
        metric_code: "P",
        metric_name: "净利润较同期",
        org_code: "C",
        org_name: "丙行",
        date: "2026-08-27",
        unit: "元",
        value: "-1.00",
        display: "-1.00元",
      },
    ],
  };
}

const answer = "甲行净利润较同期减少5.00元。具体原因还需进一步核实。";
function harness(sources = [{ ref: "e1", evidence: source() }]) {
  const reportResponse = {
    kind: "business_report",
    status: "succeeded",
    delivery: "business_evidence_v1",
    answer_policy: "verified_report_v1",
    public_answer: answer,
    gaps: [],
    report: {
      summary: answer,
      sections: [],
      body_evidence: [{ paragraph: 1, evidence_refs: ["run-1.f1"] }],
    },
  };
  const analysisReport = vi
    .fn<(payload: Record<string, unknown>) => Promise<Record<string, unknown>>>()
    .mockResolvedValue(reportResponse);
  const analysisExecute = vi.fn(),
    queryMetric = vi.fn();
  const backend = { analysisReport, analysisExecute, queryMetric } as unknown as BackendClient;
  const request = testRequestContext(backend, new MemoryCommandBridge(), {
    originalMessage: "哪些机构的利润下降",
    answerEvidence: () => Promise.resolve(sources),
  });
  return { request, analysisReport, analysisExecute, queryMetric, reportResponse };
}

const failedAnswer: AgentMessage = {
  role: "toolResult",
  toolName: "analysis_answer",
  toolCallId: "attempt",
  timestamp: 0,
  isError: false,
  content: [],
  details: {
    kind: "analysis_answer",
    status: "ARGUMENT_ERROR",
    error_code: "ANALYSIS_REPORT_NUMBER",
  },
};

async function submitFinal(test: ReturnType<typeof harness>, failure: unknown,
  input: Parameters<typeof executeInquiryReport>[0]): Promise<unknown> {
  expect(failure).toMatchObject({terminate:false, details:{status:"ARGUMENT_ERROR", final_revision:true}});
  const receipt = failure as {details:unknown;content:[{type:"text";text:string}]};
  expect(JSON.parse(receipt.content[0].text)).toMatchObject({action:"revise_from_verified"});
  const messages = await test.request.turnMessages!();
  test.request.turnMessages = () => Promise.resolve([...messages, {...failedAnswer, toolCallId:"second",
    isError:true, content:receipt.content, details:receipt.details}]);
  return runTool(createInquiryAnswerTool(), input, test.request) as Promise<unknown>;
}

describe("已执行查询方案的结构报告", () => {
  it("按段反馈可见短引用，不把内部运行编号和其他字段交给模型", async () => {
    const test = harness();
    test.analysisReport.mockRejectedValueOnce(new BackendApiError(422, "数值错误", "ANALYSIS_REPORT_NUMBER", {
      issues:[{location:"正文第2段", code:"ANALYSIS_REPORT_NUMBER", message:"金额不匹配",
        source_refs:["run-1.f1","other-run.f1"], extra:"不可透传"}],
    }));
    const result = await runTool(createInquiryAnswerTool(), {body:"建议复核。\n\n余额999元{{e1.v1|cite}}。"},
      test.request) as {content:[{text:string}]};
    expect(JSON.parse(result.content[0].text)).toMatchObject({action:"revise_answer",
      issues:[{location:"正文第2段",paragraph_refs:["e1.v1"]}]});
    expect(JSON.stringify(result)).not.toMatch(/run-1|other-run|不可透传/);
  });
  it.each([0,1,2])("复合问答的自然补充稿一律在后端核验前提交（此前退修 %i 次）",async failures=>{
    const test=harness();
    const proof={kind:"metric_discovery_read",operation_id:test.request.operationId,status:"succeeded",
      request:{mode:"examples"},scope:"",summary_only:false,pending:[],history_sources:{organizationScopes:[],tasks:[]},
      facts:{total:1,groups:[{label:"元",total:1,has_more:false,items:[{metric_name:"存款余额"}]}]}};
    const message:AgentMessage={role:"toolResult",toolName:"respond_without_business_action",toolCallId:"read",timestamp:0,
      content:[],isError:false,details:proof};
    test.request.turnMessages=()=>Promise.resolve([message,...Array.from({length:failures},()=>({
      ...message,isError:true,details:{kind:"conversation_reply",status:"ARGUMENT_ERROR",
        error_code:"DISCOVERY_DRAFT",operation_id:test.request.operationId},
    }))]);
    const draft="另外目录还可查询存款余额，具体覆盖需另行核实。";
    const result=await runTool(createInquiryAnswerTool(),{body:"本期利润{{e1.v1}}。",discovery_answer:draft},
      test.request) as {details:unknown};
    expect(test.analysisReport.mock.calls[0]?.[0].summary).toContain(draft);
    expect(result.details).toMatchObject({public_answer:answer,partial_analysis:true});
    expect(JSON.stringify(result.details)).not.toContain(draft);
    const noSupplement = await runTool(createInquiryAnswerTool(),{body:"本期利润{{e1.v1}}。"},
      test.request) as {details:unknown};
    expect(noSupplement.details).toMatchObject({public_answer:answer,partial_analysis:true});
    expect(JSON.stringify(noSupplement.details)).not.toContain("当前启用目录共");
  });
  it("启用目录说明与正式回答分别绑定，目录不能替代数值校验",async()=>{
    const test=harness();
    const proof={kind:"metric_discovery_read",operation_id:test.request.operationId,status:"succeeded",
      request:{mode:"examples"},scope:"",summary_only:false,pending:[],history_sources:{organizationScopes:[],tasks:[]},
      facts:{total:1,groups:[{label:"元",total:1,has_more:false,items:[{metric_name:"存款余额"}]}]}};
    const message:AgentMessage={role:"toolResult",toolName:"respond_without_business_action",toolCallId:"read",timestamp:0,
      content:[],isError:false,details:proof};
    test.request.turnMessages=()=>Promise.resolve([message]);
    const result=await runTool(createInquiryAnswerTool(),{body:"本期利润{{e1.v1}}。",discovery_answer:"也能查询其他指标。{{metrics}}"},
      test.request) as {details:unknown};
    expect(test.analysisReport).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(test.analysisReport.mock.calls)).not.toContain("{{metrics}}");
    expect(result.details).toHaveProperty("public_answer",expect.stringContaining(answer));
    expect(result.details).toHaveProperty("report.summary",expect.stringContaining("也能查询其他指标。当前启用目录共1个指标"));
  });
  it.each(["body", "diagnosis"] as const)("无预设方案的专题报告 %s 以同一回执核验正文及标题", async (field) => {
    const test = harness();
    const body = field === "body" ? "# 盈利专题\n本期利润{{e1.v1}}。"
      : "# 盈利专题\n\n## 关键发现\n\n本期利润{{e1.v1}}。";
    const summary = body.replace("{{e1.v1}}", "-5.00元");
    const input = {document_kind: "report" as const, [field]: body};
    const reply = {kind: "business_report", status: "succeeded", public_answer: summary,
      partial_analysis: false, report: {summary, presentation: {scope: "甲行", document_title: "盈利专题"}}};
    test.analysisReport.mockResolvedValue(reply);
    const result = await executeInquiryReport(input, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      summary: body.replace("e1.v1", "run-1.f1"), run_refs: ["run-1"],
      presentation: {document_kind: "report", ...(field === "diagnosis" ? {profile: "diagnostic"} : {})},
    });
    expect(result.details).toHaveProperty("report.presentation", {
      scope: "甲行", document_kind: "report", document_title: "盈利专题",
    });
    const canonical = summary.replace("盈利专题", "净利润专题");
    test.analysisReport.mockResolvedValueOnce({...reply, public_answer: canonical, report: {
      summary: canonical, presentation: {scope: "甲行", document_title: "净利润专题"},
    }});
    expect((await executeInquiryReport(input, test.request)).details)
      .toHaveProperty("report.presentation.document_title", "净利润专题");
    for (const change of [{partial_analysis: true}, {narrative_repaired: true},
      {report: {...reply.report, summary: "已核实的筛选名单。"}},
      {report: {...reply.report, presentation: {scope: "甲行"}}}]) {
      test.analysisReport.mockResolvedValueOnce({...reply, ...change});
      const metadata = (await executeInquiryReport(input, test.request)).details;
      expect(metadata).toHaveProperty("report.presentation.document_kind", "answer");
      expect(metadata).not.toHaveProperty("report.presentation.document_title");
    }
    test.analysisReport.mockResolvedValueOnce({kind: "analysis_report_preview", status: "succeeded", preview_text: summary});
    expect(await createInquiryReportPreview()(body, test.request, undefined, false,
      field === "diagnosis" ? "report_diagnosis" : "report_body")).toBe(summary);
    expect(test.analysisReport.mock.calls.at(-1)?.[0]).toMatchObject({
      preview: true, presentation: {document_kind: "report", ...(field === "diagnosis" ? {profile: "diagnostic"} : {})},
    });
    const unverified = await executeInquiryReport({...input, [field]: "# 专题\n\n事实{{fake}}。"}, test.request);
    expect(unverified.details).toHaveProperty("error_code", "ANALYSIS_REPORT_REFERENCE");
    const noRefs = await executeInquiryReport({...input, [field]: "# 专题\n\n没有引用。"}, test.request);
    expect(noRefs.details).toHaveProperty("error_code", "ANALYSIS_REPORT_REFERENCE");
    expect(noRefs.content).toHaveProperty("0.text", expect.stringMatching(/替换.*cite不显示数值/));
    const noTitle = await executeInquiryReport({...input, [field]: "专题情况{{e1.v1}}。"}, test.request);
    expect(noTitle.details).toHaveProperty("error_code", "ANALYSIS_REPORT_FORMAT");
  });
  it("已有其他报告方案时明确专题交付继续使用所选正文和来源", async () => {
    const test = harness();
    const plan = {id: "finance", version: "v1", text: "经营", org_codes: ["A"],
      report_layout: {title: "经营报告", sections: [{id: "all", title: "经营", metric_codes: ["P"], table: true}]}};
    const receipt: AgentMessage = {role: "toolResult", toolName: "topic_query", toolCallId: "topic",
      timestamp: 1, content: [], isError: false, details: {topic_execution: {completed: true, report_plan: plan}}};
    test.request.turnMessages = async () => [receipt];
    test.request.answerEvidence = async () => [{ref: "e1", evidence: {...source(), ...receipt.details as object}}];
    const body = "# 贷款专题\n\n数据{{e1.v1}}。";
    await executeInquiryReport({document_kind: "report", body}, test.request);
    test.analysisReport.mockResolvedValueOnce({kind: "analysis_report_preview", status: "succeeded", preview_text: "数据"});
    await createInquiryReportPreview()(body, test.request, undefined, false, "report_body");
    for (const [payload] of test.analysisReport.mock.calls)
      expect(payload).toMatchObject({summary: body.replace("e1.v1", "run-1.f1"), presentation: {document_kind: "report"}});
  });
  it("沿用既有方案回执时普通回答只交付本轮正文和引用", async () => {
    const test = harness();
    const receipt: AgentMessage = {role: "toolResult", toolName: "topic_query", toolCallId: "topic",
      timestamp: 1, content: [], isError: false, details: {topic_execution: {completed: true,
        report_plan: {id: "finance", version: "v1", text: "历史方案", org_codes: ["A"], report_layout: {
          title: "历史经营报告", sections: [{id: "s1", title: "旧章节", metric_codes: ["P"], table: true}],
        }},
      }}};
    test.request.turnMessages = async () => [{role: "user", content: "利润多少", timestamp: 0}, receipt];
    test.request.answerEvidence = async () => [{ref: "e1", evidence: {...source(), ...receipt.details as object}}];
    const body = "利润{{e1.v1}}。";
    await executeInquiryReport({body, charts: []}, test.request);
    test.analysisReport.mockResolvedValueOnce({kind: "analysis_report_preview", status: "succeeded", preview_text: "利润。"});
    await createInquiryReportPreview()(body, test.request, undefined, false);
    expect(test.analysisReport.mock.calls.map(([payload]) => payload.summary)).toEqual([
      "利润{{run-1.f1}}。", "利润{{run-1.f1}}。",
    ]);
  });
});

describe("正文与参考查询的范围分离", () => {
  it("预览和正式交付均保留用户要求复述的业务表述，并解析事实引用", async () => {
    const test = harness();
    test.request.originalMessage = "查甲行净利润较同期的变化，并复述“具体原因还需核实”。";
    const body = "甲行净利润较同期{{e1.v1}}，具体原因还需核实。";
    await executeInquiryReport({ body }, test.request);
    test.analysisReport.mockResolvedValueOnce({ kind: "analysis_report_preview", status: "succeeded", preview_text: answer });
    await createInquiryReportPreview()(body, test.request, undefined, false);
    const summary = "甲行净利润较同期{{run-1.f1}}，具体原因还需核实。";
    expect(test.analysisReport.mock.calls.map(([payload]) => payload.summary)).toEqual([summary, summary]);
  });

  it("本轮独立补查仅在正文引用时作为背景进入报告", async () => {
    const primary = source("primary");
    const reference = { ...source("reference"), inquiry_scope_role: "reference" as const };
    const test = harness([
      { ref: "e1", evidence: primary },
      { ref: "e2", evidence: reference },
    ]);
    await executeInquiryReport({ body: "甲行{{e1.v1}}。" }, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      run_refs: ["primary"],
      context_run_refs: [],
    });
    await executeInquiryReport({ body: "甲行{{e1.v1}}，参考机构{{e2.v2}}。" }, test.request);
    expect(test.analysisReport.mock.calls[1]?.[0]).toMatchObject({
      run_refs: ["primary", "reference"],
      context_run_refs: ["reference"],
    });
  });

  it("正文恢复复用本轮已选事实，不将选定机构展开成完整查询集合", async () => {
    const test = harness();
    await executeInquiryReport({ body: "甲行{{e1.v1}}。" }, test.request, undefined, true);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      fallback: true,
      focus_refs: ["run-1.f1"],
    });
  });

  it("参考机构的日期覆盖不作为主查询的可用日期依据", async () => {
    const primary = { ...source("primary"), org_codes: ["A"] };
    const reference = {
      ...source("reference"),
      org_codes: ["B"],
      inquiry_scope_role: "reference" as const,
    };
    const test = harness([
      { ref: "e1", evidence: primary },
      { ref: "e2", evidence: reference },
    ]);
    test.request.turnMessages = () =>
      Promise.resolve([
        {
          role: "toolResult",
          toolName: "metric_availability",
          toolCallId: "reference-dates",
          timestamp: 0,
          isError: false,
          content: [],
          details: {
            kind: "data_availability",
            status: "succeeded",
            request: { dimension: "dates", metric_codes: ["P"], org_codes: ["B"] },
          },
        },
      ]);
    await executeInquiryReport({ body: "甲行{{e1.v1}}，乙行{{e2.v2}}。" }, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      context_run_refs: ["reference"],
    });
    expect(test.analysisReport.mock.calls[0]?.[0]).not.toHaveProperty("availability_requests");
  });
});

describe("报告收尾复用主目标实际执行覆盖", () => {
  const target: InquiryTargetSnapshot = {
    version: 1,
    ref: "target:op-1",
    operationId: "op-1",
    sourceQuestion: "甲乙两行利润对比",
    topic: "利润对比",
    organizations: { codes: ["A", "B"], names: ["甲行", "乙行"] },
    time: { date_selection: "exact", start: "2026-08-27", end: "2026-08-27" },
  };
  function queryReceipt(codes: string[], day = "2026-08-27", operation = "op-1") {
    const evidence = {
      ...source(`run-${codes.join("-")}-${day}`, operation),
      org_codes: codes,
      evidence_items: source(`run-${codes.join("-")}-${day}`, operation).evidence_items.filter(item => codes.includes(item.org_code)),
      inquiry_scope: { codes, names: codes },
      inquiry_date: { date_selection: "exact", start: day, end: day },
      date_selection: "exact",
      requested_start: day,
      requested_end: day,
    };
    const message: AgentMessage = {
      role: "toolResult",
      toolName: "metric_query",
      toolCallId: evidence.run_ref,
      timestamp: 0,
      isError: false,
      content: [],
      details: { ...evidence, inquiry_target_snapshot: target },
    };
    return { evidence, message };
  }
  function withQueries(queries: ReturnType<typeof queryReceipt>[]) {
    const test = harness(
      queries.map(({ evidence }, index) => ({ ref: `e${index + 1}`, evidence })),
    );
    test.request.inquiryTargetContext = { version: 1 };
    test.request.answerEvidence = () =>
      Promise.resolve(queries.map(({ evidence }, index) => ({ ref: `e${index + 1}`, evidence })));
    test.request.turnMessages = () => Promise.resolve(queries.map(({ message }) => message));
    return test;
  }

  const diagnosis = "甲行净利润较同期{{e1.v1|change}}。";
  it("仅汇总的具名原稿退修后仍有名单，只交付正式回执的核验家数", async () => {
    const query = queryReceipt(["A", "B"]);
    query.message.details = { ...query.evidence, inquiry_target_snapshot: target, inquiry_summary_only: true };
    const test = withQueries([query]);
    const correction = new BackendApiError(422, "只报告汇总。", "ANALYSIS_REPORT_SUMMARY_ONLY");
    const verified = "本轮查询2家机构，其中1家取得有效值。";
    test.analysisReport.mockRejectedValueOnce(correction).mockRejectedValueOnce(correction)
      .mockResolvedValue({ ...test.reportResponse, partial_analysis: true, public_answer: verified,
        report: { ...test.reportResponse.report, summary: verified } });
    const submit = (): Promise<unknown> =>
      runTool(createInquiryAnswerTool(), { body: "甲行已核实。{{e1.v1|cite}}" }, test.request);
    const failed = await submit();
    if (!failed || typeof failed !== "object" || !("details" in failed)) throw new Error("缺少退修回执");
    expect(failed.details).toMatchObject({ status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_SUMMARY_ONLY" });
    test.request.turnMessages = () => Promise.resolve([query.message, { ...failedAnswer, details: failed.details }]);
    const delivered = await submitFinal(test, await submit(), {body:verified});
    expect(test.analysisReport.mock.calls.map(([payload]) => payload.summary_only)).toEqual([true, true, true]);
    expect(test.analysisReport.mock.calls.at(-1)?.[0]).toMatchObject({summary:verified,narrative_contract:"model_v1"});
    expect(delivered).toMatchObject({ details: { inquiry_summary_only: true, public_answer: verified },
      content: [{ text: verified }] });
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  function lineageInquiry(question: string, attributionRequest?: string) {
    const query = queryReceipt(["A", "B"]);
    query.message.details = {...query.evidence, inquiry_target_snapshot: {...target, sourceQuestion: question},
      ...(attributionRequest ? {inquiry_attribution_request: attributionRequest} : {})};
    const test = withQueries([query]);
    test.request.originalMessage = question;
    return test;
  }

  const lineage = {type: "lineage" as const, evidence_refs: ["e1.v1"]};
  const bar = {type: "bar" as const, evidence_refs: ["e1.v1", "e1.v2"]};

  it.each(["implicit", "child", "text"])("追问结论的正式差额决定归因主项 %s", async mode => {
    const query = queryReceipt(["A", "B"]);
    const reasons = [{metric_code: "P", org_code: "A", date: "2026-08-27"}];
    query.message.details = {...query.evidence, inquiry_target_snapshot: target,
      inquiry_attribution_request: "为什么增加", inquiry_attribution_anchors: reasons};
    const test = withQueries([query]);
    const input = {diagnosis: "分项变化为{{e1.v2|change}}。",
      ...(mode === "child" ? {charts: [{...lineage, evidence_refs: ["e1.v2"]}]}
         : mode === "text" ? {charts: []} : {})};
    await executeInquiryReport(input, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toHaveProperty("attribution_refs", ["run-A-B-2026-08-27.f1"]);
    if (mode === "text") expect(test.analysisReport.mock.lastCall?.[0]).not.toHaveProperty("lineage_ref");
    else expect(test.analysisReport.mock.lastCall?.[0]).toHaveProperty("lineage_ref", "run-A-B-2026-08-27.f1");
  });

  it.each([
    {question: "两家利润为什么下降？", charts: [lineage]},
    {question: "请沿指标关系下钻两家利润同比变化。", charts: [lineage, bar]},
  ])("本轮明确归因或下钻时可选直接关系图 $question", async ({question, charts}) => {
    const test = lineageInquiry(question, question);
    await executeInquiryReport({diagnosis, charts}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      lineage_ref: "run-A-B-2026-08-27.f1", presentation: {profile: "diagnostic"},
    });
  });

  it.each(["两家利润是多少？", "两家利润较上月增幅和变动额是多少？"])(
    "普通比较即使误选下钻图也保留普通回答 %s", async question => {
      const test = lineageInquiry(question);
      await executeInquiryReport({diagnosis, charts: [lineage]}, test.request);
      const payload = test.analysisReport.mock.calls[0]?.[0];
      expect(payload).not.toHaveProperty("lineage_ref");
      expect(payload).not.toHaveProperty("presentation");
    },
  );


  it.each([
    {question: "照着电台播报的形式讲讲背后的变化", chart: true, preference: "none"},
    {question: "给我一段可以直接念出来的分析", chart: false, preference: "none"},
    {question: "沿着分项看看同比怎么涨的", chart: true, preference: undefined},
  ])("交付使用本轮已经确定的展示偏好 $question", async ({question, chart, preference}) => {
    const query = queryReceipt(["A", "B"]);
    query.message.details = {...query.evidence, inquiry_target_snapshot: target,
      inquiry_attribution_request: question,
      ...(preference ? {inquiry_chart_preference: preference} : {}),
      inquiry_attribution_anchors: [{metric_code: "P", org_code: "A", date: "2026-08-27"}]};
    const test = withQueries([query]);
    test.request.originalMessage = question;
    const result = await executeInquiryReport({diagnosis, ...(chart ? {charts: [lineage, bar]} : {})}, test.request);
    const payload = test.analysisReport.mock.lastCall?.[0];
    expect(payload).toHaveProperty("attribution_refs", ["run-A-B-2026-08-27.f1"]);
    if (preference === "none") {
      expect(payload).not.toHaveProperty("lineage_ref");
      expect(result.details).toMatchObject({report: {charts: []}});
    } else {
      expect(payload).toHaveProperty("lineage_ref", "run-A-B-2026-08-27.f1");
    }
  });

  it.each([["e1.v2"], ["e9.v1"]])("主项不是正文中的事实时不出图 %s", async ref => {
    const question = "两家利润为什么下降？";
    const test = lineageInquiry(question, question);
    await executeInquiryReport({diagnosis, charts: [{...lineage, evidence_refs: [ref]}]}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).not.toHaveProperty("lineage_ref");
  });

  it.each([false, true])("只要文字时，单一或重复正文均无图并保留归因回答 %s", async duplicate => {
    const reason = "为什么下降？";
    const test = lineageInquiry("两家利润为什么下降？只要文字。", reason);
    const previous = {diagnosis, ...(duplicate ? {body: diagnosis} : {}), charts: [], lineage_ref: "e1.v1"};
    const tool = createInquiryReportTool();
    const result = await runTool(tool, tool.prepareArguments?.(previous), test.request);
    const payload = test.analysisReport.mock.calls[0]?.[0];
    expect(payload).toMatchObject({presentation: {profile: "diagnostic"},
      summary: "甲行净利润较同期{{run-A-B-2026-08-27.f1|change}}。"});
    expect(payload).not.toHaveProperty("lineage_ref");
    expect(result.details.report.charts).toEqual([]);
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("仅兼容待执行的旧选图参数，当前 charts 优先于旧引用", () => {
    const tool = createInquiryReportTool();
    expect(tool.parameters.properties).not.toHaveProperty("lineage_ref");
    expect(tool.prepareArguments?.({diagnosis, lineage_ref: "e1.v1"})).toEqual({diagnosis, charts: [lineage]});
    expect(tool.prepareArguments?.({diagnosis, chart: bar, lineage_ref: "e1.v1"})).toEqual({diagnosis, charts: [bar, lineage]});
    expect(tool.prepareArguments?.({diagnosis, chart: bar})).toEqual({diagnosis, chart: bar});
    expect(tool.prepareArguments?.({diagnosis, charts: [bar], lineage_ref: "e1.v1"})).toEqual({diagnosis, charts: [bar]});
  });

  it.each([undefined, "为什么下降？"])("两份不同正文要求原地纠正，归因声明不能替模型挑选正文 %s", async reason => {
    const test = lineageInquiry("两家利润同比如何？", reason);
    const body = "乙行{{e1.v2}}。";
    const conflict = await executeInquiryReport({body, diagnosis, charts: [lineage]}, test.request);
    expect(conflict.details).toMatchObject({
      status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_FORMAT", retryable: true,
    });
    expect(test.analysisReport).not.toHaveBeenCalled();
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("相同正文只交付一次，归因和图表仍按本轮声明与正文引用处理", async () => {
    const test = lineageInquiry("两家利润为什么下降？", "为什么下降？");
    await executeInquiryReport({body: diagnosis, diagnosis, charts: [lineage]}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toHaveProperty("lineage_ref", "run-A-B-2026-08-27.f1");
    await executeInquiryReport({body: diagnosis, diagnosis, charts: [{...lineage, evidence_refs: ["e1.v2"]}]}, test.request);
    expect(test.analysisReport.mock.calls[1]?.[0]).not.toHaveProperty("lineage_ref");

    const ordinary = lineageInquiry("两家利润变动额是多少？");
    const body = "乙行{{e1.v2}}。";
    await executeInquiryReport({body, diagnosis: body, charts: [lineage]}, ordinary.request);
    expect(ordinary.analysisReport.mock.calls[0]?.[0]).toHaveProperty("summary", "乙行{{run-A-B-2026-08-27.f2}}。");
    expect(ordinary.analysisReport.mock.calls[0]?.[0]).not.toHaveProperty("presentation");
    expect(ordinary.analysisReport.mock.calls[0]?.[0]).not.toHaveProperty("lineage_ref");
  });

  it("本轮已明确追问原因时，普通正文在预览和交付时都使用已有归因处理", async () => {
    const query = queryReceipt(["A", "B"]);
    query.message.details = {
      ...query.evidence,
      inquiry_target_snapshot: {
        ...target, sourceQuestion: "两家利润同比如何，为什么下降？",
      },
      inquiry_attribution_request: "为什么下降",
    };
    const test = withQueries([query]);
    const body = "甲行净利润较同期{{e1.v1|change}}。";
    test.analysisReport.mockResolvedValueOnce({
      kind: "analysis_report_preview", status: "succeeded", preview_text: answer,
    });
    await createInquiryReportPreview()(body, test.request, undefined, false);
    await executeInquiryReport({body}, test.request);
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    for (const [payload] of test.analysisReport.mock.calls) {
      expect(payload).toMatchObject({presentation: {profile: "diagnostic"}, value_refs: [query.evidence.run_ref + ".f1"]});
    }
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it.each([
    { label: "只查甲行", queries: [queryReceipt(["A"])], missing: ["B"] },
    { label: "查错期间", queries: [queryReceipt(["A", "B"], "2026-07-31")], missing: ["A", "B"] },
    {
      label: "乙行仅有历史来源",
      queries: [queryReceipt(["A"]), queryReceipt(["B"], "2026-08-27", "old-op")],
      missing: ["B"],
    },
  ])("$label时不能预览或完整交付双机构目标", async ({ queries, missing }) => {
    const test = withQueries(queries);
    test.analysisReport.mockResolvedValueOnce({
      kind: "analysis_report_preview",
      status: "succeeded",
      preview_text: answer,
    });
    expect(await createInquiryReportPreview()("甲行{{e1.v1}}。", test.request)).toBeUndefined();
    expect(test.analysisReport).not.toHaveBeenCalled();

    const result = await executeInquiryReport({ body: "甲行{{e1.v1}}。" }, test.request);
    expect(result).not.toHaveProperty("terminate", true);
    expect(result.details).toMatchObject({
      kind: "analysis_answer",
      status: "ARGUMENT_ERROR",
      error_code: "INQUIRY_TARGET_INCOMPLETE",
      validation_stage: "prerequisite",
      target_coverage: {
        target_ref: target.ref,
        complete: false,
        missing_org_codes: missing,
        requested_time: target.time,
      },
    });
    expect(result.content[0]?.text).toContain("missing_org_codes");
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  it("分批覆盖主目标后继续查局部历史期间，不撤回已完成覆盖", async () => {
    const test = withQueries([
      queryReceipt(["A"]),
      queryReceipt(["B"]),
      queryReceipt(["A"], "2026-07-31"),
    ]);
    const result = await executeInquiryReport({ body: "甲行{{e1.v1}}。" }, test.request);
    expect(result).toMatchObject({
      terminate: true,
      details: { kind: "business_report", status: "succeeded" },
    });
    expect(test.analysisReport.mock.calls[0]?.[0]).toHaveProperty("run_refs", [
      "run-A-2026-08-27",
      "run-B-2026-08-27",
      "run-A-2026-07-31",
    ]);
  });

  it("正常零行查询证明目标已执行，可交付缺数说明", async () => {
    const query = queryReceipt(["A", "B"]);
    query.evidence.evidence_items = [];
    query.message.details = { ...query.evidence, row_count: 0, inquiry_target_snapshot: target };
    const test = withQueries([query]);
    test.analysisReport.mockResolvedValue({
      kind: "business_report",
      status: "succeeded",
      public_answer: "目标日期没有数据。",
      report: { summary: "目标日期没有数据。", sections: [] },
    });
    expect(await executeInquiryReport({ body: "目标日期没有数据。" }, test.request)).toMatchObject({
      terminate: true,
      details: { public_answer: "目标日期没有数据。" },
    });
    expect(test.analysisReport).toHaveBeenCalledOnce();
  });

  const empty = {...source(), execution_mode: "inquiry", row_count: 0, evidence_items: [],
    query_execution: {status: "completed"}, data_availability: {status: "no_records"}};

  it("报告补查全空时由后端核实正文，纠正耗尽只交付本次缺口", async () => {
    const test = harness([{ ref: "e1", evidence: empty }]);
    const correction = new BackendApiError(422, "请回读保留段的数据。", "ANALYSIS_REPORT_NUMBER");
    test.analysisReport.mockRejectedValueOnce(correction).mockRejectedValueOnce(correction);
    const submit = () =>
      runTool(
        createInquiryAnswerTool(),
        {
          body: "# 经营简报\n\n原数据为18万元。\n\n当日无值。",
          document_kind: "report",
        },
        test.request,
      );
    expect(await submit()).toMatchObject({
      details: { status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_NUMBER" },
    });
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    const summary = "# 经营简报\n\n当日没有记录，建议核对报送日期。";
    await submitFinal(test, await submit(), {body:summary,document_kind:"report"});
    expect(test.analysisReport.mock.calls.at(-1)?.[0]).toMatchObject({
      run_refs: ["run-1"],
      context_run_refs: [],
      narrative_contract: "model_v1", summary,
    });
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("续问补查全空时可回读保留段，交付只加入正文选中的历史来源", async () => {
    const query = queryReceipt(["A", "B"]);
    Object.assign(query.evidence, {
      execution_mode: "inquiry",
      row_count: 0,
      evidence_items: [],
      query_execution: empty.query_execution,
      data_availability: empty.data_availability,
    });
    query.message.details = {
      ...query.evidence,
      inquiry_target_snapshot: { ...target, parentRef: "prior" },
    };
    const test = withQueries([query]);
    const { name, parameters } = createInquiryAnswerTool();
    const tools = [{ name: "analysis_read" }, { name, parameters }];
    const withoutHistory = inquiryPayload({ tools }, [query.message], true, "native", test.request);
    expect(withoutHistory.tools).toHaveProperty("1.parameters.properties.document_kind");
    expect(withoutHistory.tools).not.toHaveProperty("1.parameters.properties.charts");
    const previous = source("retained", "prior");
    const receipt = (details: unknown): AgentMessage => ({
      ...query.message,
      details,
    });
    preparePreviousAnswerReferences(test.request, [
      receipt(previous),
      receipt({
        kind: "business_report",
        status: "succeeded",
        public_answer: "已查得上期数据。",
        run_refs: ["retained"],
        report: { body_evidence: [{ paragraph: 1, evidence_refs: ["retained.f1"] }] },
      }),
    ], "已查得上期数据。", [previous]);
    const payload = inquiryPayload({ tools }, [query.message], true, "native", test.request);
    expect(payload.tools).toMatchObject([
      { name: "analysis_read" },
      {
        name,
        parameters: {
          properties: {
            body: parameters.properties.body,
            document_kind: parameters.properties.document_kind,
          },
        },
      },
    ]);
    expect(payload.tools).toHaveProperty("1.description", expect.stringContaining("analysis_read"));
    // 标题前误写统计范围时，第一次纠正就要告知如何核验未改段落。
    const invalidHeading = await executeInquiryReport({
      body: "统计日期 2026-08-27\n\n# 简报\n\n原数据为18万元。\n\n指定日期无值。", document_kind: "report",
    }, test.request);
    expect(invalidHeading).toHaveProperty("details.error_code", "ANALYSIS_REPORT_FORMAT");
    expect(invalidHeading.content[0]?.text).toContain("analysis_read");
    expect(test.analysisReport).not.toHaveBeenCalled();
    const current = query.evidence.run_ref;
    await executeInquiryReport({ body: "原数据为18万元。\n\n指定日期缺数。" }, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      run_refs: [current],
      context_run_refs: [],
      history_available: true,
    });
    test.request.answerEvidence = () =>
      Promise.resolve([
        { ref: "e1", evidence: query.evidence },
        { ref: "e2", evidence: previous },
        { ref: "e3", evidence: source("replaced", "prior") },
      ]);
    await executeInquiryReport({ body: "原数据为18万元。\n\n指定日期缺数。" }, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      run_refs: [current],
      context_run_refs: [],
      history_available: true,
    });
    const body = "# 简报\n\n原比较为{{e2.v1}}。\n\n新查询当日无值。";
    await executeInquiryReport({ body, document_kind: "report" }, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      run_refs: [current, "retained"],
      context_run_refs: ["retained"],
      summary: body.replace("e2.v1", "retained.f1"),
    });
  });

  it("归因稿没有引用时先指明修正方式，再失败只交本轮事实给后端复核", async () => {
    const query = queryReceipt(["A", "B"]);
    query.message.details = {...query.evidence, inquiry_target_snapshot: target,
      inquiry_attribution_request: "为什么下降"};
    const test = withQueries([query]);
    const submit = () => runTool(createInquiryAnswerTool(), {body: "缺口来自其他项目。"}, test.request);
    const first: unknown = await submit();
    expect(first).toHaveProperty("content.0.text", expect.stringContaining("{{e1.v1"));
    expect(first).toMatchObject({details: {error_code: "ANALYSIS_REPORT_REFERENCE", draft_reference_error: true}});
    if (!first || typeof first !== "object" || !("details" in first)) throw new Error("缺少纠错回执");
    expect(test.analysisReport).not.toHaveBeenCalled();
    test.request.turnMessages = () => Promise.resolve([query.message, {
      role: "toolResult", toolName: "analysis_answer", toolCallId: "first", timestamp: 1,
      isError: true, content: [], details: first.details,
    }]);
    await submitFinal(test, await submit(), {body:diagnosis});
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      run_refs: [query.evidence.run_ref], narrative_contract:"model_v1", sections: [], fact_bindings: [],
    });
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("查空说明预览沿用正式事实核验，无需引用不存在的数值", async () => {
    const test = harness([{ref: "e1", evidence: empty}]);
    const body = "本期没有记录，不能据此判断变化。";
    test.analysisReport.mockResolvedValue({kind: "analysis_report_preview", status: "succeeded", preview_text: body});
    expect(await createInquiryReportPreview()(body, test.request, undefined, false)).toBe(body);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      preview: true, narrative_contract: "model_v1", run_refs: ["run-1"], summary: body,
    });
  });

  it("要求说明原因但本轮均查空时，正文可说明无法归因的理由，不要求引用不存在的事实", async () => {
    const query = queryReceipt(["A", "B"]);
    Object.assign(query.evidence, {execution_mode: "inquiry", evidence_items: [], row_count: 0,
      query_execution: empty.query_execution, data_availability: empty.data_availability});
    query.message.details = {...query.evidence, inquiry_target_snapshot: target,
      inquiry_attribution_request: "解释变化原因，并说明怎么核对"};
    const test = withQueries([query]);
    const body = "缺少同期基数，无法判断变动来自哪个分项。\n请财务部门提供同期间明细，核对分项变化。";
    const result = await executeInquiryReport({body}, test.request);
    expect(result.terminate).toBe(true);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      run_refs: [query.evidence.run_ref], summary: body, fact_bindings: [],
    });
    expect(test.analysisReport.mock.calls[0]?.[0]).not.toHaveProperty("missing_inputs");
  });

  it.each(["请财务部门补充同日费用明细。", ""])("兼容旧请求单独提交补数建议 %j，原查询仍由后端核验", async advice => {
    const test = harness([{ref: "e1", evidence: empty}]);
    const result: unknown = await runTool(createInquiryAnswerTool(), {missing_inputs: advice}, test.request);
    expect(result).toHaveProperty("terminate", true);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      run_refs: ["run-1"], summary: "", sections: [], fact_bindings: [],
      ...(advice ? {missing_inputs: advice} : {}),
    });
  });

  it("补数建议不能替代有值、历史或未完成查询的正文，也不能绕过来源要求", async () => {
    for (const evidence of [
      [], [empty, source("run-2")], [{...empty, execution_turn_id: "old"}],
      [{...empty, query_execution: {status: "partial"}}], [{...empty, topic_execution: {completed: true}}],
      [{...empty, plan: {...empty.plan, steps: empty.plan.steps.map(step => ({...step, method: "filter"}))}}],
      [{...empty, has_fact_conflicts: true}],
    ]) {
      const test = harness(evidence.map((item, index) => ({ref: `e${index + 1}`, evidence: item})));
      const result = await executeInquiryReport({missing_inputs: ""}, test.request);
      expect(result.details).toHaveProperty("status", "ARGUMENT_ERROR");
      expect(test.analysisReport).not.toHaveBeenCalled();
    }
  });

  it("普通取数全部查空仍要覆盖主目标，不能只查一家就替另一家交付缺数", async () => {
    const query = queryReceipt(["A"]);
    Object.assign(query.evidence, {execution_mode: "inquiry", evidence_items: [], row_count: 0,
      query_execution: empty.query_execution, data_availability: empty.data_availability});
    query.message.details = {...query.evidence, inquiry_target_snapshot: target};
    const test = withQueries([query]);
    const result = await executeInquiryReport({missing_inputs: ""}, test.request);
    expect(result.details).toHaveProperty("error_code", "INQUIRY_TARGET_INCOMPLETE");
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  it.each(["建议向财务部门核实同期收入和费用，确认取值范围。", "", "目标日期没有数据。"])(
    "有正文时旧建议字段不改变核验方式，保留原稿和未重复的建议 %j", async advice => {
    const query = queryReceipt(["A", "B"]);
    query.evidence.evidence_items = [];
    query.message.details = {...query.evidence, row_count: 0, inquiry_target_snapshot: target};
    const test = withQueries([query]);
    const body = "目标日期没有数据。";
    await runTool(createInquiryAnswerTool(), {body, missing_inputs: advice}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      narrative_contract: "model_v1", summary: advice && advice !== body ? body + "\n\n" + advice : body,
    });
    expect(test.analysisReport.mock.calls[0]?.[0]).not.toHaveProperty("missing_inputs");
  });

  it("查空正文引用修正失败时，独立补数建议仍随原来源交由后端核验", async () => {
    const test = harness([{ref: "e1", evidence: {...source(), evidence_items: [], analysis_date: ""}}]);
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    const advice = "向财务部门核实同一统计日的收入与费用明细。";
    const failure: unknown = await runTool(createInquiryAnswerTool(), {body: "没有数据{{e1.v1}}。", missing_inputs: advice}, test.request);
    const summary = "没有数据。\n\n" + advice;
    await submitFinal(test, failure, {body: summary});
    expect(test.analysisReport).toHaveBeenCalledOnce();
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      run_refs: ["run-1"], narrative_contract:"model_v1", summary,
    });
  });

  it("最近共同日不拼两个单项的日期，补齐整组后只使用整组来源", async () => {
    const common = {...target, time: {date_selection: "latest_common", anchor_date: "2026-12-03"}};
    function run(id: string, codes: string[], day: string) {
      const base = source(id);
      return {...base, date_selection: "latest_common", checked_on: common.time.anchor_date,
        inquiry_target_snapshot: common, org_codes: common.organizations.codes,
        metric_descriptors: codes.map(code => ({...base.metric_descriptors[0]!, code})),
        evidence_items: codes.flatMap(code => common.organizations.codes.map(org =>
          ({...base.evidence_items[0]!, ref: `${id}.${org}.${code}`, metric_code: code, org_code: org, date: day}))),
      };
    }
    const sources = [run("first", ["P"], "2026-08-27"), run("second", ["Q"], "2026-07-31")];
    const test = harness();
    test.request.answerEvidence = async () => sources.map((evidence, index) => ({ref: `e${index + 1}`, evidence}));
    test.request.inquiryTargetContext = {version: 1};
    test.request.turnMessages = async () => sources.map(details => ({role: "toolResult", toolName: "metric_query",
      toolCallId: details.run_ref, details, content: [], isError: false, timestamp: 0}));
    const partial = {body: "所查余额为{{e1.v1}}。"};
    expect((await executeInquiryReport(partial, test.request)).details).toMatchObject({
      error_code: "INQUIRY_TARGET_INCOMPLETE",
    });
    expect(test.analysisReport).not.toHaveBeenCalled();

    const fallback = await executeInquiryReport(partial, test.request, undefined, true);
    expect(fallback.terminate, JSON.stringify(fallback.details)).toBe(true);
    expect(test.analysisReport.mock.calls.at(-1)?.[0].planning_gaps).toContain(
      "尚未在同一次查询中核实全部指标和机构的共同统计日，单项结果只能按各自的实际日期参考。",
    );
    sources.push(run("joint", ["P", "Q"], "2026-07-31"));
    const wrongSource = await executeInquiryReport(partial, test.request);
    expect(wrongSource.details).toMatchObject({
      error_code: "ANALYSIS_REPORT_REFERENCE",
    });
    expect(wrongSource.content[0]?.text).toContain("整组查询 e3");
    expect((await executeInquiryReport({body: "本期分别为{{e3.v1}}与{{e3.v3}}。"}, test.request)).terminate).toBe(true);
    expect(test.analysisReport.mock.calls.at(-1)?.[0].run_refs).toEqual(["joint"]);

    sources.push(Object.assign(run("reference", ["R"], "2026-06-30"), {inquiry_scope_role: "reference"}));
    await executeInquiryReport({body: "共同日利润为{{e3.v1}}，另查的参考值为{{e4.v1}}。"}, test.request);
    expect(test.analysisReport.mock.calls.at(-1)?.[0]).toMatchObject({
      run_refs: ["joint", "reference"], context_run_refs: ["reference"],
    });
  });

  it("没有共同日时退回误用的单项引用，纠正后保留模型说明及建议", async () => {
    const common = {...target, time: {date_selection: "latest_common", anchor_date: "2026-12-03"}};
    const base = {...source(), org_codes: target.organizations.codes, inquiry_target_snapshot: common};
    const gap = {ref: "joint.g1", type: "gap", display: "所查范围没有共同统计日。"};
    const main = {...base, run_ref: "joint", checked_on: common.time.anchor_date, date_selection: "latest_common",
      row_count: 0, evidence_items: [gap], gaps: [gap.display], inquiry_issues: [] as string[],
      requirement_dispositions: [{id: "q1", question: "两行利润最近共同统计日？", step_ids: ["s1"], status: "gap", reason: gap.display}]};
    const extra = (id: string, selection: string) => ({...base, run_ref: id, date_selection: selection,
      evidence_items: base.evidence_items.map(atom => ({...atom, ref: id + atom.ref}))});
    const local = [extra("separate", "latest_snapshot")];
    const test = harness();
    test.request.inquiryTargetContext = {version: 1};
    const sources = () => [main, ...local];
    test.request.answerEvidence = async () => sources().map((evidence, i) => ({ref: `e${i + 1}`, evidence}));
    test.request.turnMessages = async () => sources().map(details => ({role: "toolResult", toolName: "metric_query",
      toolCallId: details.run_ref, details, content: [], isError: false, timestamp: 0}));
    const answerWith = (body: string) => executeInquiryReport({body}, test.request);
    const wrong = "各自最新：{{e2.v1|format=money}}，{{e2.v2|format=money}}。";
    expect((await answerWith(wrong)).details).toMatchObject({error_code:"ANALYSIS_REPORT_REFERENCE"});
    expect(test.analysisReport).not.toHaveBeenCalled();
    const corrected = "未取得共同日，建议核实各自报送时间。";
    expect((await answerWith(corrected)).terminate).toBe(true);
    expect(test.analysisReport.mock.calls.at(-1)?.[0]).toMatchObject({run_refs: ["joint"], summary: corrected, focus_refs: []});
    test.analysisReport.mockClear();
    local.splice(0, 1, extra("first", "exact"), extra("second", "exact"));
    expect((await answerWith("第一日{{e2.v1}}，第二日{{e3.v1}}。")).details).toMatchObject({error_code:"ANALYSIS_REPORT_REFERENCE"});
    expect(test.analysisReport).not.toHaveBeenCalled();

    const rejected = async (body = wrong) => {
      test.analysisReport.mockClear();
      expect((await answerWith(body)).details).toMatchObject({error_code: "ANALYSIS_REPORT_REFERENCE"});
      expect(test.analysisReport).not.toHaveBeenCalled();
    };
    await rejected("一项{{e2.v1}}，另一项{{e7.v9}}。");
    main.inquiry_issues.push("查询尚未完成");
    await rejected();
    main.inquiry_issues.pop();
    main.requirement_dispositions[0]!.status = "partial";
    await rejected();
    main.requirement_dispositions[0]!.status = "gap";
    main.evidence_items.push({...gap, ref: "joint.g2", display: "另一项尚待核实"});
    await rejected();
    main.evidence_items.pop();
    Object.assign(local[1]!, {inquiry_scope_role: "reference"});
    await rejected();
  });

  it("明确多日目标分日查询完成后允许预览和正式回答，缺口只指出未查日期", async () => {
    const multiDayTarget: InquiryTargetSnapshot = {
      ...target,
      time: {
        date_selection: "exact",
        start: "2026-06-30",
        end: "2026-07-31",
        dates: ["2026-06-30", "2026-07-31"],
      },
    };
    const queries = [queryReceipt(["A", "B"], "2026-06-30"), queryReceipt(["A"], "2026-07-31")];
    const attachTarget = (query: ReturnType<typeof queryReceipt>) => {
      query.message.details = { ...query.evidence, inquiry_target_snapshot: multiDayTarget };
      return query;
    };
    queries.forEach(attachTarget);
    const test = withQueries(queries);
    const incomplete = await executeInquiryReport({ body: "甲行{{e1.v1}}。" }, test.request);
    expect(incomplete.details).toMatchObject({
      validation_stage: "prerequisite",
      target_coverage: {
        missing_queries: [
          {
            org_code: "B",
            time: {
              date_selection: "exact",
              start: "2026-07-31",
              end: "2026-07-31",
              dates: ["2026-07-31"],
            },
          },
        ],
      },
    });
    queries.push(attachTarget(queryReceipt(["B"], "2026-07-31")));
    test.analysisReport.mockResolvedValueOnce({
      kind: "analysis_report_preview",
      status: "succeeded",
      preview_text: answer,
    });
    expect(await createInquiryReportPreview()("甲行{{e1.v1}}。", test.request)).toBe(answer);
    expect(await executeInquiryReport({ body: "甲行{{e1.v1}}。" }, test.request)).toMatchObject({
      terminate: true,
      details: { status: "succeeded", target_coverage: { complete: true } },
    });
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    expect(test.analysisReport.mock.calls[1]?.[0]).toMatchObject({
      run_refs: ["run-A-B-2026-06-30", "run-A-2026-07-31", "run-B-2026-07-31"],
    });
  });

  it("仅机构身份未决时携带真实缺口交付已有值，目录故障仍进入正文要求", async () => {
    const receipt = queryReceipt(["A"]);
    const partialTarget = {...target, organizations: {codes: ["A"], names: ["甲行"], unresolved_names: ["乙行"]}};
    const catalogNotice = "目录服务暂时不可用，本轮未能核验贷款余额。";
    const scopeNotice = "乙行的机构身份或权限尚无法确认，暂无法确认所请求的排名。";
    Object.assign(receipt.evidence, {unresolved_org_notice: scopeNotice, catalog_service_notice: catalogNotice});
    receipt.message.details = {...receipt.evidence, inquiry_target_snapshot: partialTarget};
    const test = withQueries([receipt]);
    const result = await executeInquiryReport({body: "甲行{{e1.v1}}。"}, test.request);
    expect(result.details).toMatchObject({status: "succeeded", target_coverage: {complete: false, missing_org_names: ["乙行"]}});
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({planning_gaps: expect.arrayContaining([scopeNotice, catalogNotice]) as unknown});
  });

  it("查询失败不能当成零行完成", async () => {
    const failed = queryReceipt(["B"]);
    failed.message.details = {
      ...failed.evidence,
      status: "failed",
      inquiry_target_snapshot: target,
    };
    const test = withQueries([queryReceipt(["A"]), failed]);
    const result = await executeInquiryReport({ body: "甲行{{e1.v1}}。" }, test.request);
    expect(result.details).toMatchObject({
      error_code: "INQUIRY_TARGET_INCOMPLETE",
      target_coverage: { missing_org_codes: ["B"] },
    });
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  it("预算恢复仅交付已查部分并保留目标缺口，不伪装完整回答", async () => {
    const test = withQueries([queryReceipt(["A"])]);
    const result = await executeInquiryReport(
      { body: "甲行{{e1.v1}}。" },
      test.request,
      undefined,
      true,
    );
    expect(result).toMatchObject({
      terminate: true,
      details: { kind: "business_report", partial_analysis: true },
    });
    expect(result.details).toHaveProperty(
      "target_coverage",
      expect.objectContaining({ missing_org_codes: ["B"] }),
    );
    expect(result.content[0]?.text).toContain("乙行");
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      fallback: true,
      run_refs: ["run-A-2026-08-27"],
    });
  });

  it("没有本轮显式目标的旧协议和纯历史追问不新增目标义务", async () => {
    const test = harness([{ ref: "e1", evidence: source("history", "old-op") }]);
    test.request.inquiryTargetContext = {
      version: 1,
      baseline: { ...target, operationId: "old-op", ref: "target:old-op" },
    };
    expect(await executeInquiryReport({ body: "甲行{{e1.v1}}。" }, test.request)).toMatchObject({
      terminate: true,
    });
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({ context_run_refs: ["history"] });
  });
});

describe("问数正文预览复用报告来源转换", () => {
  const previewResponse = {
    kind: "analysis_report_preview",
    status: "succeeded",
    preview_text: "甲行净利润较同期减少5.00元。",
  };

  it("仅汇总预览沿用当前请求的明确偏好，拒绝具名前缀且不读取其他历史", async () => {
    const test = harness();
    test.request.inquirySummaryOnly = true;
    const messages = vi.fn(() => Promise.resolve([]));
    test.request.turnMessages = messages;
    test.analysisReport.mockRejectedValueOnce(new BackendApiError(422, "仅汇总。", "ANALYSIS_REPORT_SUMMARY_ONLY"));
    const result = await createInquiryReportPreview()("甲行{{e1.v1}}。", test.request);
    expect(result).toBeUndefined();
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({ summary_only: true, preview: true });
    expect(messages).not.toHaveBeenCalled();
  });

  it.each(["未声明目标", "已可信受理"])("%s的预览不读取无用历史，正式报告仍读取", async (mode) => {
    const test = harness();
    if (mode === "已可信受理") {
      test.request.inquiryTargetContext = { version: 1 };
      test.request.inquiryAdmission = { targets: [], answerReceipts: [] };
    }
    const turnMessages = vi
      .fn<() => Promise<AgentMessage[]>>()
      .mockRejectedValue(new Error("无关历史读取暂不可用"));
    test.request.turnMessages = turnMessages;
    test.analysisReport.mockResolvedValueOnce(previewResponse);

    expect(await createInquiryReportPreview()("甲行{{e1.v1}}。", test.request)).toBe(
      previewResponse.preview_text,
    );
    expect(turnMessages).not.toHaveBeenCalled();

    turnMessages.mockResolvedValue([]);
    expect(await executeInquiryReport({ body: "甲行{{e1.v1}}。" }, test.request)).toMatchObject({
      terminate: true,
      details: { status: "succeeded", public_answer: answer },
    });
    expect(turnMessages).toHaveBeenCalledOnce();
  });

  it("带来源映射的普通预览不因自动选图额外读取历史", async () => {
    const test = harness();
    const turnMessages = vi
      .fn<() => Promise<AgentMessage[]>>()
      .mockRejectedValue(new Error("无关历史读取暂不可用"));
    test.request.turnMessages = turnMessages;
    test.analysisReport.mockResolvedValueOnce({
      ...previewResponse,
      body_evidence: [{ paragraph: 1, evidence_refs: ["run-1.f1"] }],
    });
    expect(await createInquiryReportPreview()("甲行{{e1.v1}}。", test.request)).toEqual({
      text: previewResponse.preview_text,
      charts: [],
    });
    expect(turnMessages).not.toHaveBeenCalled();
  });

  it("分组图失败后的单图恢复仍复用已解析方案，不再次读取历史", async () => {
    const evidence = source();
    const profits = evidence.evidence_items.slice(0, 2);
    evidence.metric_descriptors.push({
      binding_ref: "m2", code: "Q", name: "费用较同期", unit: "万元", value_basis: "yoy",
    });
    evidence.evidence_items = [...profits, ...profits.map((atom, index) => ({
      ...atom,
      ref: `run-1.q${index + 1}`,
      metric_code: "Q",
      metric_name: "费用较同期",
      unit: "万元",
      display: `${atom.value}万元`,
    }))];
    const test = harness([{ ref: "e1", evidence }]);
    const turnMessages = vi.fn<() => Promise<AgentMessage[]>>().mockResolvedValue([]);
    test.request.turnMessages = turnMessages;
    test.analysisReport.mockResolvedValueOnce({
      kind: "business_report",
      status: "succeeded",
      public_answer: "已核验正文。",
      report: {
        summary: "已核验正文。",
        sections: [],
        body_evidence: [{ paragraph: 1, evidence_refs: ["run-1.f1", "run-1.q1"] }],
      },
    });
    const result = await executeInquiryReport({
      body: "甲行利润{{e1.v1}}，费用{{e1.v3}}。",
      charts: [{
        type: "grouped_bar", evidence_refs: evidence.evidence_items.map(atom => atom.ref),
      }],
    }, test.request);
    expect(result).toMatchObject({
      details: {
        public_answer: "已核验正文。",
        gaps: [],
        report: { summary: "已核验正文。", charts: [{ type: "bar" }, { type: "bar" }] },
      },
    });
    expect(result).not.toHaveProperty("details.partial_analysis", true);
    expect(turnMessages).toHaveBeenCalledOnce();
  });

  it("历史标题前缀等待真实引用，补齐后继续预览，未知引用仍拒绝", async () => {
    const test = harness([{ ref: "e1", evidence: source("history", "old-op") }]);
    const preview = createInquiryReportPreview();
    const title = "**关键数据**";
    expect(await preview(title, test.request)).toBeNull();
    expect(test.analysisReport).not.toHaveBeenCalled();

    const text = title + "\n\n甲行净利润较同期减少5.00元。";
    test.analysisReport.mockResolvedValue({ ...previewResponse, preview_text: text });
    expect(await preview(title + "\n\n甲行{{e1.v1}}。", test.request)).toBe(text);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      summary: "**关键数据**\n\n甲行{{history.f1}}。",
      context_run_refs: ["history"],
      focus_refs: ["history.f1"],
      preview: true,
    });

    expect(await preview(title + "\n\n甲行{{e99.v1}}。", test.request)).toBeUndefined();
    expect(test.analysisReport).toHaveBeenCalledOnce();
  });

  it("仅返回后端核验文本，转换短引用和坐标，不携带日期查询或正式交付状态", async () => {
    const test = harness();
    const messages: AgentMessage[] = [
      failedAnswer,
      {
        role: "toolResult",
        toolName: "metric_availability",
        toolCallId: "availability",
        timestamp: 1,
        isError: false,
        content: [],
        details: {
          kind: "data_availability",
          status: "succeeded",
          request: { dimension: "dates", metric_codes: ["P"], org_codes: ["A"] },
        },
      },
    ];
    test.request.turnMessages = () => Promise.resolve(messages);
    test.analysisReport.mockResolvedValue(previewResponse);
    const controller = new AbortController();

    const preview = await createInquiryReportPreview()(
      "甲行净利润较同期{{e1.v1|change|org=A|metric=P|date=2026-08-27}}。",
      test.request,
      controller.signal,
    );

    expect(preview).toBe("甲行净利润较同期减少5.00元。");
    expect(test.analysisReport).toHaveBeenCalledWith(
      {
        preview: true,
        narrative_contract: "model_v1",
        explicit_comparison_values: true,
        run_refs: ["run-1"],
        context_run_refs: [],
        focus_refs: [],
        summary: "甲行净利润较同期{{run-1.f1|change}}。",
        fact_bindings: [{ ref: "run-1.f1", org_code: "A", metric_code: "P", date: "2026-08-27" }],
        sections: [],
      },
      { signal: controller.signal },
    );
    expect(inquiryAnswerAttempts(messages)).toBe(1);
    expect(test.request.commands).toMatchObject({ record: undefined, conversationId: null });
    expect(test.analysisExecute).not.toHaveBeenCalled();
    expect(test.queryMetric).not.toHaveBeenCalled();
    expect(createInquiryReportTool().parameters.properties).not.toHaveProperty("preview");
  });

  it("历史追问复用计算身份及父事实，不重新计算或扩展历史目标", async () => {
    const test = harness([{ ref: "e1", evidence: source("history", "old-op") }]);
    test.request.answerEvidence = () =>
      Promise.resolve([
        { ref: "e1", evidence: source("history", "old-op") },
        {
          ref: "e2",
          evidence: {
            kind: "metric_calculate",
            status: "succeeded",
            execution_turn_id: "op-1",
            calculation_ref: { task_id: "task", calculation_id: "calc" },
            run_refs: ["history"],
            inputs: {
              current: { task_id: "task", fact_id: "fact-1" },
              base: { task_id: "task", fact_id: "fact-2" },
            },
            limitations: [],
            evidence_items: [
              {
                ref: "calculation.calc.difference",
                type: "calculation",
                name: "difference",
                value: "-1.75",
                unit: "元",
                display: "-1.75元",
                input_refs: ["history.f1", "history.f2"],
              },
            ],
          },
        },
      ]);
    test.analysisReport.mockResolvedValue({ ...previewResponse, preview_text: "差额-1.75元。" });

    expect(await createInquiryReportPreview()("差额{{e2.v1}}。", test.request)).toBe(
      "差额-1.75元。",
    );
    expect(test.analysisReport).toHaveBeenCalledWith(
      expect.objectContaining({
        preview: true,
        run_refs: ["history"],
        context_run_refs: ["history"],
        focus_refs: ["calculation.calc.difference"],
        calculation_refs: [{ task_id: "task", calculation_id: "calc" }],
        summary: "差额{{calculation.calc.difference}}。",
      }),
      expect.anything(),
    );
  });

  it.each(["{{e99.v1}}", "{{e1.v1", " "])("未通过现有本地引用校验不发预览：%s", async (body) => {
    const test = harness();
    expect(await createInquiryReportPreview()(body, test.request)).toBeUndefined();
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  it.each([new BackendApiError(422, "数值未验证", "ANALYSIS_REPORT_NUMBER")])(
    "校验失败只放弃预览，不产生正式失败回执",
    async (error) => {
      const test = harness();
      const messages = [failedAnswer];
      test.request.turnMessages = () => Promise.resolve(messages);
      test.analysisReport.mockRejectedValue(error);
      expect(await createInquiryReportPreview()("{{e1.v1}}", test.request)).toBeUndefined();
      expect(inquiryAnswerAttempts(messages)).toBe(1);
      expect(test.analysisReport).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { kind: "business_report", status: "succeeded", public_answer: "正式回答" },
    { ...previewResponse, preview_text: " " },
    { ...previewResponse, status: "failed" },
  ])("只接受成功且非空的预览契约", async (response) => {
    const test = harness();
    test.analysisReport.mockResolvedValue(response);
    await expect(createInquiryReportPreview()("{{e1.v1}}", test.request)).rejects.toThrow(
      "Invalid report preview response",
    );
  });

  it.each([
    new Error("服务暂不可用"),
    new BackendApiError(503, "服务暂不可用"),
    new DOMException("超时", "AbortError"),
  ])("临时错误保留分类交由观察器有界处理", async (error) => {
    const test = harness();
    test.analysisReport.mockRejectedValue(error);
    await expect(createInquiryReportPreview()("{{e1.v1}}", test.request)).rejects.toBe(error);
  });

  it.each([401, 403])("权限失败%s保持阻断", async (status) => {
    const test = harness();
    const error = new BackendApiError(status, "无权读取", "ANALYSIS_FORBIDDEN");
    test.analysisReport.mockRejectedValue(error);
    await expect(createInquiryReportPreview()("{{e1.v1}}", test.request)).rejects.toBe(error);
  });

  it("取消后不再发送预览请求，进行中取消也不返回已取得的文本", async () => {
    const test = harness();
    const controller = new AbortController();
    controller.abort();
    await expect(
      createInquiryReportPreview()("{{e1.v1}}", test.request, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(test.analysisReport).not.toHaveBeenCalled();

    const running = new AbortController();
    test.analysisReport.mockImplementation(() => {
      running.abort();
      return Promise.resolve(previewResponse);
    });
    await expect(
      createInquiryReportPreview()("{{e1.v1}}", test.request, running.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("普通调查的事实回答出口", () => {
  it("引用坐标只做协议转换，不根据原子自动填充声明", async () => {
    const test = harness();
    await runTool(
      createInquiryReportTool(),
      {
        body: "甲行{{e1.v1|org=A|metric=P|date=2026-08-27}}，乙行-3.25元{{e1.v2|org=B|metric=P|date=2026-08-27|cite}}。",
      },
      test.request,
    );
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      summary: "甲行{{run-1.f1}}，乙行-3.25元{{run-1.f2|cite}}。",
      fact_bindings: [
        { ref: "run-1.f1", org_code: "A", metric_code: "P", date: "2026-08-27" },
        { ref: "run-1.f2", org_code: "B", metric_code: "P", date: "2026-08-27" },
      ],
    });
    await runTool(createInquiryReportTool(), { body: "{{e1.v1}}" }, test.request);
    expect(test.analysisReport.mock.calls[1]?.[0]).toHaveProperty("fact_bindings", []);
  });

  it.each(["e1.v1|org=A", "e1.v1|org=A|org=B|metric=P|date=2026-08-27", "e1.v1|invalid=x"])(
    "错误的引用协议可局部修正，不被当作服务异常：%s",
    async (reference) => {
      const test = harness();
      const result: unknown = await runTool(
        createInquiryReportTool(),
        { body: `{{${reference}}}` },
        test.request,
      );
      expect(test.analysisReport).not.toHaveBeenCalled();
      expect(result).toHaveProperty(
        "details",
        expect.objectContaining({
          status: "ARGUMENT_ERROR",
          error_code: "ANALYSIS_REPORT_FORMAT",
        }),
      );
    },
  );

  it.each(["{{e1.v1|org=A|metric=P|date=2026-08-27}", "{{e1.v1", "e1.v1}}", "{{}}"])(
    "未闭合或空引用不会泄露到公开正文：%s",
    async (body) => {
      const test = harness();
      const result: unknown = await runTool(createInquiryReportTool(), { body }, test.request);
      expect(test.analysisReport).not.toHaveBeenCalled();
      expect(result).toHaveProperty(
        "details",
        expect.objectContaining({
          status: "ARGUMENT_ERROR",
          error_code: "ANALYSIS_REPORT_FORMAT",
        }),
      );
    },
  );

  it("只转交本轮所选来源范围内的成功日期请求，由后端重新查询而不相信回执日期", async () => {
    const test = harness();
    const spec = {
      dimension: "dates",
      metric_codes: ["P"],
      org_codes: ["A"],
      start: "2026-01-01",
      end: "2026-10-26",
    };
    const receipt = (request: typeof spec, isError = false): AgentMessage => ({
      role: "toolResult",
      toolName: "metric_availability",
      toolCallId: "coverage",
      timestamp: 0,
      isError,
      content: [],
      details: {
        kind: "data_availability",
        status: "succeeded",
        request,
        groups: [{ dates: ["2099-01-01"] }],
      },
    });
    test.request.turnMessages = () =>
      Promise.resolve([
        receipt({ ...spec, start: "2025-01-01" }),
        { role: "user", content: "当前问题", timestamp: 1 },
        receipt(spec),
        receipt(spec),
        receipt({ ...spec, metric_codes: ["UNRELATED"] }),
        receipt({ ...spec, org_codes: ["OUTSIDE"] }),
        receipt({ ...spec, start: "2026-02-01" }, true),
      ]);
    await runTool(createInquiryReportTool(), { body: "甲行{{e1.v1}}。" }, test.request);
    expect(test.analysisReport).toHaveBeenCalledWith(
      expect.objectContaining({ availability_requests: [spec] }),
      expect.anything(),
    );
    expect(test.analysisReport.mock.calls[0]![0]).not.toHaveProperty("allowed_dates");
  });

  it("时间切换仅透传本轮已核验查询的备选，历史备选不复活", async () => {
    const variants = [{ label: "按完整年度", start: "2024-01-01", end: "2025-12-31" }];
    const current = { ...source(), time_variants: variants };
    const historical = {
      ...source("old", "old-op"),
      time_variants: [{ label: "旧备选", start: "2020-01-01", end: "2020-12-31" }],
    };
    const test = harness([
      { ref: "e1", evidence: current },
      { ref: "e2", evidence: historical },
    ]);
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行{{e1.v1}}。" },
      test.request,
    );
    expect(result).toMatchObject({ details: { time_variants: variants } });
    test.request.timeOverride = { start: "2024-01-01", end: "2025-12-31" };
    const switched: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行{{e1.v1}}。" },
      test.request,
    );
    expect(switched).not.toHaveProperty("details.time_variants");
  });

  it("默认使用成功来源，将自然正文引用交后端校验并保持正式正文", async () => {
    const test = harness();
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行净利润较同期{{e1.v1|change}}。\n\n具体原因还需进一步核实。" },
      test.request,
    );
    expect(result).toMatchObject({
      terminate: true,
      content: [{ text: answer }],
      details: {
        kind: "business_report",
        public_answer: answer,
        report: { summary: answer },
      },
    });
    expect(test.analysisReport).toHaveBeenCalledWith(
      {
        narrative_contract: "model_v1",
        explicit_comparison_values: true,
        run_refs: ["run-1"],
        context_run_refs: [],
        focus_refs: [],
        summary: "甲行净利润较同期{{run-1.f1|change}}。\n\n具体原因还需进一步核实。",
        fact_bindings: [],
        sections: [],
      },
      expect.anything(),
    );
    expect(test.analysisExecute).not.toHaveBeenCalled();
    expect(test.queryMetric).not.toHaveBeenCalled();
  });

  it("正式报告保留每次引用独立选择的方向或有符号值", async () => {
    const test = harness();
    await runTool(
      createInquiryReportTool(),
      { body: "甲行净利润较同期{{e1.v1|change}}，差额为{{e1.v1|signed}}。" },
      test.request,
    );
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      explicit_comparison_values: true,
      summary: "甲行净利润较同期{{run-1.f1|change}}，差额为{{run-1.f1|signed}}。",
      run_refs: ["run-1"],
    });
  });
  it("将历史榜单相对指定机构的严格比较家数交给报告核验", async () => {
    const test = harness();
    const evidence = source();
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: {
      ...evidence, evidence_items: [...evidence.evidence_items, {ref: "run-1.j1", type: "observation",
        judgment_kind: "ranking", higher_count: 2, median: "2万元", difference_from_median: "-1万元",
        mean_excluding_self: "3万元", difference_from_mean_excluding_self: "-2万元",
        input_refs: evidence.evidence_items.map(atom => atom.ref)}],
    }}]);
    const body = "比这家机构高的有{{e1.j1|higher_count}}。中位数{{e1.j1|median}}，"
      + "低于中位数{{e1.j1|difference_from_median|magnitude}}，差值{{e1.j1|difference_from_median|signed}}。"
      + "其他机构均值{{e1.j1|mean_excluding_self}}，差值{{e1.j1|difference_from_mean_excluding_self|signed}}。";
    await runTool(createInquiryReportTool(), {body}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      summary: body.replaceAll("e1.j1", "run-1.j1"),
    });
  });

  it("允许同一指标和机构不限定日期查覆盖，不把实际可用日期作为模型提交的事实", async () => {
    const test = harness();
    const spec = { dimension: "dates", metric_codes: ["P"], org_codes: ["A"] };
    test.request.turnMessages = () =>
      Promise.resolve([
        {
          role: "toolResult",
          toolName: "metric_availability",
          toolCallId: "coverage",
          timestamp: 0,
          isError: false,
          content: [],
          details: { kind: "data_availability", status: "succeeded", request: spec },
        },
      ]);
    await runTool(createInquiryReportTool(), { body: "甲行{{e1.v1}}。" }, test.request);
    expect(test.analysisReport).toHaveBeenCalledWith(
      expect.objectContaining({ availability_requests: [spec] }),
      expect.anything(),
    );
  });

  it("Markdown表格转义不改变引用坐标", async () => {
    const test = harness();
    await runTool(
      createInquiryReportTool(),
      { body: "| 数值 |\n|---|\n| {{e1.v1\\|org=A\\|metric=P\\|date=2026-08-27}} |" },
      test.request,
    );
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      fact_bindings: [{ ref: "run-1.f1", org_code: "A", metric_code: "P", date: "2026-08-27" }],
    });
  });

  it.each(["e99.v1", "outside.f1"])("未知正文引用 %s 在调用后端前拒绝", async (ref) => {
    const test = harness();
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: `甲行{{${ref}}}。` },
      test.request,
    );
    expect(result).toMatchObject({
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        error_code: "ANALYSIS_REPORT_REFERENCE",
      },
    });
    expect(result).not.toHaveProperty("terminate", true);
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  it("追问收尾保留全部本轮来源，历史仅带入正文实际引用的来源", async () => {
    const test = harness([
      { ref: "e1", evidence: source() },
      { ref: "e2", evidence: source("run-2", "old-op") },
      { ref: "e3", evidence: source("run-3", "old-op") },
    ]);
    test.analysisReport.mockImplementation((payload) => {
      expect(payload.run_refs).toEqual(["run-1", "run-2"]);
      expect(payload.context_run_refs).toEqual(["run-2"]);
      return Promise.resolve({
        kind: "business_report",
        status: "succeeded",
        delivery: "business_evidence_v1",
        answer_policy: "verified_report_v1",
        public_answer: answer,
        gaps: [],
        report: {
          summary: answer,
          sections: [],
          body_evidence: [{ paragraph: 1, evidence_refs: ["run-3.f1"] }],
        },
      });
    });
    const tool = createInquiryReportTool();
    const previous = {
      body: "甲行{{e2.v1}}，乙行{{e1.v2}}。\n\n甲行净利润较同期减少5.00元。",
      evidence_refs: ["e1", "e2"],
    };
    const result: unknown = await runTool(
      tool,
      tool.prepareArguments?.(previous) ?? previous,
      test.request,
    );
    expect(result).toHaveProperty(
      "details",
      expect.objectContaining({ kind: "business_report", status: "succeeded" }),
    );
    expect(result).toHaveProperty("terminate", true);
  });

  it("已引用历史判断的跨运行父事实一起鉴权，无关历史不进入报告", async () => {
    const test = harness();
    test.request.answerEvidence = () =>
      Promise.resolve([
        { ref: "e1", evidence: source("current") },
        { ref: "e2", evidence: source("parent", "old-op") },
        {
          ref: "e3",
          evidence: {
            ...source("judgment", "old-op"),
            evidence_items: [
              {
                ref: "judgment.j1",
                type: "observation",
                judgment_kind: "comparison",
                input_refs: ["parent.f1"],
              },
            ],
          },
        },
        { ref: "e4", evidence: source("unused", "old-op") },
      ]);
    const result = await executeInquiryReport({ body: "甲行下降{{e3.j1|cite}}。" }, test.request);
    expect(result).toHaveProperty("terminate", true);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      run_refs: ["current", "parent", "judgment"],
      context_run_refs: ["parent", "judgment"],
    });
  });

  it("同一运行历史重读不会把本轮查询标成历史，且只向后端鉴权一次", async () => {
    const test = harness([
      { ref: "e1", evidence: source("current") },
      { ref: "e2", evidence: source("current", "old-op") },
    ]);
    await executeInquiryReport({ body: "甲行{{e2.v1}}。" }, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      run_refs: ["current"],
      context_run_refs: [],
    });
  });

  it("历史来源始终按正文引用选取，仍保留本轮实际查询的目标", async () => {
    const sources = Array.from({ length: 7 }, (_, index) => ({
      ref: `e${index + 1}`,
      evidence: source(`run-${index + 1}`, index === 6 ? "op-1" : "old-op"),
    }));
    const test = harness(sources);
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行{{e1.v1}}，乙行{{e7.v2}}。" },
      test.request,
    );
    expect(result).toHaveProperty("terminate", true);
    expect(test.analysisReport).toHaveBeenCalledWith(
      expect.objectContaining({
        run_refs: ["run-1", "run-7"],
        context_run_refs: ["run-1"],
        focus_refs: [],
      }),
      expect.anything(),
    );
  });

  it.each([13, MAX_INVESTIGATION_CALLS * Math.ceil(MAX_QUERY_METRICS / PLAN_METRIC_LIMIT)])(
    "%i个本轮来源在预览、正式交付及恢复中均保留完整目标",
    async (count) => {
      const sources = Array.from({ length: count }, (_, index) => ({
        ref: `e${index + 1}`,
        evidence: source(`run-${index + 1}`),
      }));
      const test = harness(sources);
      const input = { body: "甲行{{e1.v1}}。" };
      test.analysisReport.mockResolvedValueOnce({
        kind: "analysis_report_preview",
        status: "succeeded",
        preview_text: "甲行-5.00元。",
      });
      await createInquiryReportPreview()(input.body, test.request);
      const normal = await executeInquiryReport(input, test.request);
      const recovered = await executeInquiryReport(input, test.request, undefined, true);
      expect(normal).toHaveProperty("terminate", true);
      expect(recovered).toHaveProperty("details.partial_analysis", true);
      expect(test.analysisReport).toHaveBeenCalledTimes(3);
      for (const [payload] of test.analysisReport.mock.calls) {
        expect(payload.run_refs).toEqual(sources.map((item) => item.evidence.run_ref));
        expect(payload.context_run_refs).toEqual([]);
      }
    },
  );

  it("历史来源超过上限时，先前准备的图表来源也须纳入后端鉴权", async () => {
    const test = harness(
      Array.from({ length: 7 }, (_, index) => ({
        ref: `e${index + 1}`,
        evidence: source(`run-${index + 1}`, index === 6 ? "op-1" : "old-op"),
      })),
    );
    test.request.turnMessages = () =>
      Promise.resolve([
        {
          role: "toolResult",
          toolName: "analysis_chart",
          toolCallId: "chart",
          timestamp: 0,
          isError: false,
          content: [],
          details: {
            kind: "inquiry_chart",
            status: "succeeded",
            selection: { type: "bar", evidence_refs: ["run-5.f1", "run-6.f2"] },
            source_refs: ["run-5.f1", "run-6.f2"],
            run_refs: ["run-5", "run-6"],
          },
        },
      ]);
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行{{e1.v1}}，乙行{{e7.v2}}。" },
      test.request,
    );
    expect(result).toHaveProperty("terminate", true);
    expect(test.analysisReport).toHaveBeenCalledWith(
      expect.objectContaining({
        run_refs: ["run-1", "run-5", "run-6", "run-7"],
        context_run_refs: ["run-1", "run-5", "run-6"],
      }),
      expect.anything(),
    );
    expect(result).toHaveProperty("details.report.charts[0].source_refs", ["run-5.f1", "run-6.f2"]);
  });

  it("失效预备图不占用历史来源名额，六个当前查询目标仍完整交付", async () => {
    const test = harness(
      Array.from({ length: 7 }, (_, index) => ({
        ref: `e${index + 1}`,
        evidence: source(`run-${index + 1}`, index < 6 ? "op-1" : "old-op"),
      })),
    );
    test.request.turnMessages = () =>
      Promise.resolve([
        {
          role: "toolResult",
          toolName: "analysis_chart",
          toolCallId: "chart",
          timestamp: 0,
          isError: false,
          content: [],
          details: {
            kind: "inquiry_chart",
            status: "succeeded",
            selection: { type: "bar", evidence_refs: ["run-7.f1", "unavailable.f2"] },
            source_refs: ["run-7.f1", "unavailable.f2"],
            run_refs: ["run-7", "unavailable"],
          },
        },
      ]);
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行{{e1.v1}}。" },
      test.request,
    );
    expect(result).toMatchObject({
      terminate: true,
      details: { kind: "business_report", status: "succeeded" },
    });
    expect(test.analysisReport).toHaveBeenCalledWith(
      expect.objectContaining({
        run_refs: ["run-1", "run-2", "run-3", "run-4", "run-5", "run-6"],
        context_run_refs: [],
        focus_refs: [],
      }),
      expect.anything(),
    );
    expect(result).toHaveProperty("details.report.charts", []);
    expect(result).toHaveProperty("details.public_answer", expect.stringContaining(answer));
    expect(result).toHaveProperty("details.public_answer", expect.stringContaining("图表"));
  });

  it("失败来源不能用于正式回答", async () => {
    const test = harness([{ ref: "e1", evidence: { ...source(), status: "failed" } }]);
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行{{e1.v1}}。" },
      test.request,
    );
    expect(result).toHaveProperty("details.error_code", "ANALYSIS_REPORT_EVIDENCE");
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  it.each(["ANALYSIS_REPORT_NUMBER", "ANALYSIS_REPORT_SCOPE"])(
    "%s 结构化退回模型，只校验一次，不触发事实列表回退或补查",
    async (code) => {
      const test = harness();
      const message = "正文第2段引用了口径未确认的比例，暂不用于分析。";
      test.analysisReport.mockRejectedValue(new BackendApiError(422, message, code));
      const result: unknown = await runTool(
        createInquiryReportTool(),
        { body: "甲行{{e1.v1}}。" },
        test.request,
      );
      expect(result).toMatchObject({
        content: [{ text: expect.stringContaining(message) }],
        details: {
          kind: "analysis_answer",
          status: "ARGUMENT_ERROR",
          error_code: code,
          retryable: true,
        },
      });
      expect(result).not.toHaveProperty("terminate", true);
      const feedback = JSON.parse((result as {content:{text:string}[]}).content[0]!.text);
      expect(feedback).toMatchObject({code, action:"revise_answer", issues:[{code,message}]});
      expect(test.analysisReport).toHaveBeenCalledOnce();
      expect(test.analysisReport.mock.calls[0]![0]).not.toHaveProperty("fallback");
      expect(test.analysisExecute).not.toHaveBeenCalled();
      expect(test.queryMetric).not.toHaveBeenCalled();
    },
  );

  it("事实恢复前置说明不改变两段事实各自的来源对应关系", async () => {
    const test = harness();
    test.analysisReport.mockResolvedValueOnce({
      kind: "business_report",
      status: "succeeded",
      public_answer: "甲行减少5元。\n\n乙行减少3.25元。",
      report: {
        summary: "甲行减少5元。\n\n乙行减少3.25元。",
        sections: [],
        body_evidence: [
          { paragraph: 1, evidence_refs: ["run-1.f1"] },
          { paragraph: 2, evidence_refs: ["run-1.f2"] },
        ],
      },
    });
    const result = await executeInquiryReport(
      { body: "甲行{{e1.v1}}，乙行{{e1.v2}}。" },
      test.request,
      undefined,
      true,
    );
    expect(result).toHaveProperty("details.report.body_evidence", [
      { paragraph: 2, evidence_refs: ["run-1.f1"] },
      { paragraph: 3, evidence_refs: ["run-1.f2"] },
    ]);
    expect(result).toHaveProperty(
      "details.report.summary",
      expect.stringContaining("甲行减少5元。\n\n乙行减少3.25元。"),
    );
  });

  it("参数失败后首次正文数字错误交回模型局部修正，不清空分析内容", async () => {
    const test = harness();
    test.request.turnMessages = () => Promise.resolve([{ ...failedAnswer, details: undefined }]);
    test.analysisReport.mockRejectedValueOnce(
      new BackendApiError(422, "正文第2段比例缺少计算依据", "ANALYSIS_REPORT_NUMBER"),
    );
    const result: unknown = await runTool(
      createInquiryAnswerTool(),
      { body: "甲行{{e1.v1}}。" },
      test.request,
    );
    expect(result).toMatchObject({
      details: { status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_NUMBER" },
    });
    expect(result).not.toHaveProperty("terminate", true);
    expect(test.analysisReport).toHaveBeenCalledOnce();
    expect(test.analysisReport.mock.calls[0]![0]).not.toHaveProperty("fallback");
  });

  it("报告工具只返回本次校验结果，不根据历史回执自行重试", async () => {
    const test = harness();
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    test.analysisReport.mockRejectedValue(
      new BackendApiError(422, "正文数字无依据", "ANALYSIS_REPORT_NUMBER"),
    );
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行{{e1.v1}}。" },
      test.request,
    );
    expect(result).toMatchObject({
      details: { status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_NUMBER" },
    });
    expect(test.analysisReport).toHaveBeenCalledOnce();
  });

  it.each([401, 403])("%s 保持鉴权阻断，不交付已有来源", async (status) => {
    const test = harness();
    const error = new BackendApiError(status, "无权读取来源", "ANALYSIS_FORBIDDEN");
    test.analysisReport.mockRejectedValue(error);
    await expect(
      runTool(createInquiryReportTool(), { body: "甲行{{e1.v1}}。" }, test.request),
    ).rejects.toBe(error);
    expect(test.analysisReport).toHaveBeenCalledOnce();
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("未知交付异常保留可追踪诊断，不把异常内容发给模型或重复重试", async () => {
    const test = harness();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    test.analysisReport.mockRejectedValue(new TypeError("secret SQL\npassword=private"));
    try {
      const result: unknown = await runTool(
        createInquiryReportTool(),
        { body: "甲行{{e1.v1}}。" },
        test.request,
      );
      expect(result).toMatchObject({
        details: {
          status: "error",
          retryable: false,
          error_code: "INQUIRY_REPORT_FAILED",
        },
      });
      expect(log).toHaveBeenCalledOnce();
      const diagnostic: unknown = JSON.parse(String(log.mock.calls[0]?.[0]));
      expect(diagnostic).toMatchObject({
        event: "inquiry_report_failed",
        request_id: test.request.requestId,
        operation_id: test.request.operationId,
        error_type: "TypeError",
      });
      expect(JSON.stringify([result, diagnostic])).not.toMatch(/secret SQL|password=private/);
      expect(test.analysisReport).toHaveBeenCalledOnce();
    } finally {
      log.mockRestore();
    }
  });

  it("空结果正文修正仍失败时，由后端重验原始零行后交付缺数说明", async () => {
    const test = harness([
      { ref: "e1", evidence: { ...source(), evidence_items: [], analysis_date: "" } },
    ]);
    test.request.turnMessages = () =>
      Promise.resolve([
        {
          role: "toolResult",
          toolName: "analysis_answer",
          toolCallId: "attempt",
          timestamp: 0,
          isError: false,
          content: [],
          details: { kind: "analysis_answer", status: "ARGUMENT_ERROR" },
        },
      ]);
    test.analysisReport.mockRejectedValueOnce(
      new BackendApiError(422, "正文数值未通过校验", "ANALYSIS_REPORT_NUMBER"),
    );
    const result: unknown = await runTool(
      createInquiryAnswerTool(),
      { body: "未通过校验的草稿。" },
      test.request,
    );
    const summary = "没有记录，无法确认走势。";
    expect(await submitFinal(test, result, {body:summary})).toHaveProperty("terminate", true);
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    expect(test.analysisReport.mock.calls[1]![0]).toMatchObject({
      summary,
      sections: [],
      narrative_contract:"model_v1",
      run_refs: ["run-1"],
    });
    expect(test.analysisExecute).not.toHaveBeenCalled();
    expect(test.queryMetric).not.toHaveBeenCalled();
  });

  it.each(["current", "mixed", "reuse"])(
    "%s修订稿仍有错误时由模型重写，保留独立建议并重新核验来源",
    async (mode) => {
      const sources = [
        { ref: "e1", evidence: source("run-1", mode === "reuse" ? "old-op" : "op-1") },
        ...(mode === "mixed" ? [{ ref: "e2", evidence: source("run-2", "old-op") }] : []),
      ];
      const test = harness(sources);
      test.request.turnMessages = () =>
        Promise.resolve([
          failedAnswer,
          {
            role: "toolResult",
            toolName: "analysis_chart",
            toolCallId: "chart",
            timestamp: 1,
            isError: false,
            content: [],
            details: {
              kind: "inquiry_chart",
              status: "succeeded",
              selection: { type: "bar", evidence_refs: ["run-1.f1", "run-1.f2"] },
              source_refs: ["run-1.f1", "run-1.f2"],
              run_refs: ["run-1"],
            },
          },
        ]);
      const verified = "甲行-5.00元，乙行-3.25元。\n\n建议另行核实阈值。";
      test.analysisReport
        .mockRejectedValueOnce(new BackendApiError(422, "草稿数字无依据", "ANALYSIS_REPORT_NUMBER"))
        .mockResolvedValueOnce({
          ...test.reportResponse, public_answer: verified, partial_analysis: true,
          report: {
            ...test.reportResponse.report, summary: verified,
            body_evidence: [{ paragraph: 1, evidence_refs: ["run-1.f1", "run-1.f2"] }],
          },
        });
      const failure: unknown = await runTool(
        createInquiryAnswerTool(),
        { body: "甲行{{e1.v1}}，乙行{{e1.v2}}。\n\n未核验阈值999元。" },
        test.request,
      );
      expect(test.analysisReport).toHaveBeenCalledOnce();
      const result = await submitFinal(test, failure, {body:"甲行{{e1.v1}}，乙行{{e1.v2}}。\n\n建议另行核实阈值。"});
      expect(result).toMatchObject({
        terminate: true,
        details: {
          kind: "business_report",
          status: "succeeded",
          partial_analysis: true,
          answer_origin: "model_limited",
        },
      });
      expect(test.analysisReport).toHaveBeenCalledTimes(2);
      expect(test.analysisReport.mock.calls[1]![0]).toEqual({
        explicit_comparison_values: true,
        run_refs: ["run-1"],
        context_run_refs: mode === "reuse" ? ["run-1"] : [],
        focus_refs: mode === "reuse" ? ["run-1.f1", "run-1.f2"] : [],
        summary: "甲行{{run-1.f1}}，乙行{{run-1.f2}}。\n\n建议另行核实阈值。",
        sections: [],
        fact_bindings: [],
        narrative_contract: "model_v1",
      });
      expect(result).toHaveProperty("details.public_answer", verified);
      expect(result).toHaveProperty("details.report.summary", verified);
      expect(result).toHaveProperty("details.report.charts[0].source_refs", [
        "run-1.f1",
        "run-1.f2",
      ]);
      expect(test.analysisExecute).not.toHaveBeenCalled();
      expect(test.queryMetric).not.toHaveBeenCalled();
    },
  );

  it.each(["body", "chart", "prepared"])(
    "%s明确选择的事实进入恢复范围，本轮与历史不扩大选择",
    async (selection) => {
      const test = harness([
        { ref: "e1", evidence: source("current") },
        { ref: "e2", evidence: source("history", "old-op") },
        { ref: "e3", evidence: source("unselected-history", "old-op") },
        { ref: "e4", evidence: source("current-other") },
      ]);
      const chart = { type: "bar" as const, evidence_refs: ["current.f1", "history.f2"] };
      test.request.turnMessages = () =>
        Promise.resolve([
          failedAnswer,
          ...(selection === "prepared"
            ? [
                {
                  role: "toolResult" as const,
                  toolName: "analysis_chart",
                  toolCallId: "chart",
                  timestamp: 1,
                  isError: false,
                  content: [],
                  details: {
                    kind: "inquiry_chart",
                    status: "succeeded",
                    selection: chart,
                    source_refs: chart.evidence_refs,
                    run_refs: ["current", "history"],
                  },
                },
              ]
            : []),
        ]);
      test.analysisReport
        .mockRejectedValueOnce(new BackendApiError(422, "草稿数字无依据", "ANALYSIS_REPORT_NUMBER"))
        .mockResolvedValueOnce({
          kind: "business_report",
          status: "succeeded",
          delivery: "business_evidence_v1",
          answer_policy: "verified_report_v1",
          public_answer: answer,
          gaps: [],
          report: {
            summary: answer,
            sections: [],
            body_evidence: [{ paragraph: 1, evidence_refs: chart.evidence_refs }],
          },
        });
      const failure: unknown = await runTool(
        createInquiryAnswerTool(),
        {
          body: `甲行{{e1.v1}}。${selection === "body" ? "乙行{{e2.v2}}。" : ""}阈值999元。`,
          ...(selection === "chart" ? { chart } : {}),
        },
        test.request,
      );
      expect(test.analysisReport.mock.calls[0]?.[0]).toHaveProperty("focus_refs", []);
      const result = await submitFinal(test, failure, {
        body: `甲行{{e1.v1}}。${selection === "body" ? "乙行{{e2.v2}}。" : ""}`,
        ...(selection === "chart" ? { chart } : {}),
      });
      expect(test.analysisReport.mock.calls[1]?.[0]).toMatchObject({
        narrative_contract: "model_v1",
        run_refs: ["current", "history", "current-other"],
        context_run_refs: ["history"],
        focus_refs: [],
      });
      expect(result).toMatchObject({ terminate: true, details: { kind: "business_report" } });
      if (selection !== "body")
        expect(result).toHaveProperty("details.report.charts[0].source_refs", chart.evidence_refs);
      expect(test.analysisReport).toHaveBeenCalledTimes(2);
      expect(test.analysisExecute).not.toHaveBeenCalled();
      expect(test.queryMetric).not.toHaveBeenCalled();
    },
  );

  it("兜底不因已读取历史就把未选择的旧事实加入关注范围", async () => {
    const test = harness([
      { ref: "e1", evidence: source("current") },
      { ref: "e2", evidence: source("history", "old-op") },
    ]);
    await executeInquiryReport({ body: "本轮事实{{e1.v1}}。" }, test.request, undefined, true);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      fallback: true,
      run_refs: ["current"],
      context_run_refs: [],
      focus_refs: ["current.f1"],
    });
  });

  it("混合来源兜底保留所选运算引用及历史父事实，不选择同次其他运算", async () => {
    const sources = [
      { ref: "e1", evidence: source("current") },
      { ref: "e2", evidence: source("history", "old-op") },
    ];
    const test = harness(sources);
    test.request.answerEvidence = () =>
      Promise.resolve([
        ...sources,
        {
          ref: "e3",
          evidence: {
            kind: "metric_calculate",
            status: "succeeded",
            execution_turn_id: "op-1",
            ...{
              calculation_ref: { task_id: "task", calculation_id: "calc" },
              run_refs: ["current", "history"],
              inputs: {
                current: { task_id: "current-task", fact_id: "current-fact" },
                base: { task_id: "history-task", fact_id: "history-fact" },
              },
              limitations: [],
              evidence_items: [
                {
                  ref: "calculation.calc.difference",
                  type: "calculation",
                  name: "difference",
                  value: "-1.75",
                  unit: "元",
                  display: "-1.75元",
                  input_refs: ["current.f1", "history.f2"],
                },
                {
                  ref: "calculation.calc.change_rate",
                  type: "calculation",
                  name: "change_rate",
                  value: "-0.5",
                  unit: "%",
                  display: "-50.00%",
                  input_refs: ["current.f1", "history.f2"],
                },
              ],
            },
          },
        },
      ]);
    await executeInquiryReport({ body: "差额{{e3.v1}}。" }, test.request, undefined, true);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      fallback: true,
      run_refs: ["current", "history"],
      context_run_refs: ["history"],
      focus_refs: ["calculation.calc.difference"],
      calculation_refs: [{ task_id: "task", calculation_id: "calc" }],
    });
  });

  it.each(["judgment", "calculation", "judgment-with-calculation", "missing-input", "cycle"])(
    "历史%s沿原始依据链选择事实，缺失或循环依据不能静默忽略",
    async (kind) => {
      const current = source("current"),
        history = source("history", "old-op");
      const test = harness();
      test.request.answerEvidence = () =>
        Promise.resolve([
          { ref: "e1", evidence: current },
          {
            ref: "e2",
            evidence: {
              ...history,
              evidence_items: [
                ...history.evidence_items.map((atom, index) => ({
                  ...atom,
                  fact_id: `fact-${index + 1}`,
                })),
                kind === "judgment" || kind === "cycle"
                  ? {
                      ref: "history.j1",
                      type: "observation",
                      judgment_kind: "ranking",
                      input_refs: [kind === "cycle" ? "history.j1" : "history.f2"],
                    }
                  : {
                      ref: "history.c1",
                      type: "calculation",
                      input_fact_refs: [kind === "missing-input" ? "missing-fact" : "fact-2"],
                    },
                ...(kind === "judgment-with-calculation"
                  ? [
                      {
                        ref: "history.j1",
                        type: "observation",
                        judgment_kind: "direction",
                        input_refs: ["history.c1"],
                      },
                    ]
                  : []),
              ],
            },
          },
        ]);
      const result = await executeInquiryReport(
        {
          body: `已选依据{{${kind === "judgment" || kind === "judgment-with-calculation" || kind === "cycle" ? "e2.j1" : "e2.v4"}}}。`,
        },
        test.request,
        undefined,
        true,
      );
      if (kind === "missing-input" || kind === "cycle") {
        expect(result).toHaveProperty("details.error_code", "ANALYSIS_REPORT_REFERENCE");
        expect(test.analysisReport).not.toHaveBeenCalled();
      } else {
        expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
          fallback: true,
          run_refs: ["current", "history"],
          context_run_refs: ["history"],
          focus_refs: [kind === "judgment" ? "history.j1" : "history.f2"],
        });
      }
    },
  );

  it.each(["judgment", "judgment-with-fact", "fact"])(
    "历史排名有81条父事实时，%s保留等价来源引用而不截断或扩大选择",
    async (selection) => {
      const history = source("history", "old-op");
      const facts = Array.from({ length: 81 }, (_, index) => ({
        ...history.evidence_items[0]!,
        ref: `history.f${index + 1}`,
        org_code: `O${index + 1}`,
        org_name: `测试机构${index + 1}`,
      }));
      const test = harness();
      test.request.answerEvidence = () =>
        Promise.resolve([
          { ref: "e1", evidence: source("current") },
          {
            ref: "e2",
            evidence: {
              ...history,
              org_codes: facts.map((atom) => atom.org_code),
              evidence_items: [
                ...facts,
                {
                  ref: "history.j1",
                  type: "observation",
                  judgment_kind: "ranking",
                  input_refs: facts.map((atom) => atom.ref),
                },
              ],
            },
          },
        ]);
      await executeInquiryReport(
        {
          body:
            selection === "fact"
              ? "所选事实{{e2.v1}}。"
              : `已核验排名{{e2.j1}}。${selection === "judgment-with-fact" ? "对应事实{{e2.v1}}。" : ""}`,
        },
        test.request,
        undefined,
        true,
      );
      expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
        fallback: true,
        run_refs: ["current", "history"],
        context_run_refs: ["history"],
        focus_refs: [selection === "fact" ? "history.f1" : "history.j1"],
      });
    },
  );

  it("局部恢复保留坏引用的结构，按原位置核验，不把占位文字当成有效正文", async () => {
    const test = harness();
    await executeInquiryReport(
      {body: "已核实{{e1.v1}}。\n\n待核实{{unknown.f1}}和{{e1.v1}}。"},
      test.request, undefined, true, undefined, true,
    );
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      summary: "已核实{{run-1.f1}}。\n\n待核实{{unknown.f1}}和{{run-1.f1}}。",
      focus_refs: ["run-1.f1"], preserve_valid_conclusions: true,
    });
  });

  it.each(["body", "chart"])("事实兜底分别处理%s的未知引用，不能将其作为事实展示", async (selection) => {
    const test = harness();
    const result = await executeInquiryReport(
      {
        body: selection === "body" ? "{{unknown.f1}}" : "{{e1.v1}}",
        ...(selection === "chart"
          ? { chart: { type: "bar" as const, evidence_refs: ["e1.v1", "unknown.f1"] } }
          : {}),
      },
      test.request,
      undefined,
      true,
    );
    if (selection === "body") {
      expect(result).toHaveProperty("details.error_code", "ANALYSIS_REPORT_REFERENCE");
      expect(test.analysisReport).not.toHaveBeenCalled();
    } else {
      expect(result).toHaveProperty("details.status", "succeeded");
      expect(result).toHaveProperty("details.report.charts", []);
      expect(result).toHaveProperty("details.partial_analysis", true);
      expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({ focus_refs: ["run-1.f1"] });
    }
  });

  it("事实兜底未核验图表依据时不从失败草稿补回配图", async () => {
    const test = harness();
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    test.analysisReport.mockRejectedValueOnce(
      new BackendApiError(422, "草稿数字无依据", "ANALYSIS_REPORT_NUMBER"),
    );
    test.analysisReport.mockResolvedValueOnce({
      kind: "business_report",
      status: "succeeded",
      delivery: "business_evidence_v1",
      answer_policy: "verified_report_v1",
      public_answer: answer,
      gaps: [],
      report: { summary: answer, sections: [], body_evidence: [] },
    });
    const failure: unknown = await runTool(
      createInquiryAnswerTool(),
      {
        body: "甲行{{e1.v1}}、乙行{{e1.v2}}，阈值999元。",
        chart: { type: "bar", evidence_refs: ["e1.v1", "e1.v2"] },
      },
      test.request,
    );
    const result = await submitFinal(test, failure, {body:"甲行{{e1.v1}}。", charts:[]});
    expect(result).toHaveProperty("terminate", true);
    expect(result).toHaveProperty("details.report.charts", []);
    expect(result).not.toHaveProperty("details.public_answer", expect.stringContaining("999"));
  });

  it.each([401, 403])("事实兜底重新核验返回%s时保持权限阻断", async (status) => {
    const test = harness();
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    const forbidden = new BackendApiError(status, "来源当前不可访问", "ANALYSIS_FORBIDDEN");
    test.analysisReport
      .mockRejectedValueOnce(new BackendApiError(422, "草稿数字无依据", "ANALYSIS_REPORT_NUMBER"))
      .mockRejectedValueOnce(forbidden);
    const failure: unknown = await runTool(createInquiryAnswerTool(), { body: "甲行{{e1.v1}}，阈值999元。" }, test.request);
    await expect(submitFinal(test, failure, {body:"甲行{{e1.v1}}。"})).rejects.toBe(forbidden);
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
  });

  it.each(["ANALYSIS_REPORT_SCOPE", "ANALYSIS_REPORT_REFERENCE"])(
    "有数据来源的%s仍不得通过事实兜底绕过",
    async (code) => {
      const test = harness();
      test.request.turnMessages = () =>
        Promise.resolve([
          {
            role: "toolResult",
            toolName: "analysis_answer",
            toolCallId: "attempt",
            timestamp: 0,
            isError: false,
            content: [],
            details: { kind: "analysis_answer", status: "ARGUMENT_ERROR" },
          },
        ]);
      test.analysisReport.mockRejectedValue(new BackendApiError(422, "依据无效", code));
      const result: unknown = await runTool(
        createInquiryAnswerTool(),
        { body: "未通过校验的草稿。" },
        test.request,
      );
      expect(result).not.toHaveProperty("terminate", true);
      expect(test.analysisReport).toHaveBeenCalledOnce();
    },
  );

  it("恢复决策共用普通回复的持久预算，切换回答工具不会重置次数", async () => {
    const test = harness();
    test.request.turnMessages = () =>
      Promise.resolve([
        {
          ...failedAnswer,
          toolName: "respond_without_business_action",
          details: { kind: "conversation_reply", status: "ARGUMENT_ERROR" },
        },
      ]);
    test.analysisReport.mockRejectedValueOnce(
      new BackendApiError(422, "正文数字无依据", "ANALYSIS_REPORT_NUMBER"),
    );
    const result: unknown = await runTool(
      createInquiryAnswerTool(),
      { body: "甲行{{e1.v1}}。" },
      test.request,
    );
    expect(result).toMatchObject({ terminate:false, details: {final_revision:true} });
    expect(test.analysisReport).toHaveBeenCalledOnce();
  });

  it("旧回合的回答失败不触发新回合事实恢复", async () => {
    const test = harness();
    test.request.turnMessages = () =>
      Promise.resolve([failedAnswer, { role: "user", content: "新问题", timestamp: 1 }]);
    test.analysisReport.mockRejectedValueOnce(
      new BackendApiError(422, "正文数字无依据", "ANALYSIS_REPORT_NUMBER"),
    );
    const result: unknown = await runTool(
      createInquiryAnswerTool(),
      { body: "甲行{{e1.v1}}。" },
      test.request,
    );
    expect(result).toMatchObject({ details: { status: "ARGUMENT_ERROR" } });
    expect(test.analysisReport).toHaveBeenCalledOnce();
  });

  it("报告校验期间取消，不继续发起事实恢复", async () => {
    const test = harness(),
      controller = new AbortController();
    const error = new BackendApiError(422, "正文数字无依据", "ANALYSIS_REPORT_NUMBER");
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    test.analysisReport.mockImplementationOnce(() => {
      controller.abort();
      return Promise.reject(error);
    });
    await expect(
      runTool(
        createInquiryAnswerTool(),
        { body: "甲行{{e1.v1}}。" },
        test.request,
        withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
      ),
    ).rejects.toBe(error);
    expect(test.analysisReport).toHaveBeenCalledOnce();
  });

  it("当前读取的历史来源以context及真实关注原子再次鉴权", async () => {
    const test = harness([{ ref: "e1", evidence: source("run-1", "old-op") }]);
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行{{e1.v1}}。" },
      test.request,
    );
    expect(result).toHaveProperty("terminate", true);
    expect(test.analysisReport).toHaveBeenCalledWith(
      expect.objectContaining({
        run_refs: ["run-1"],
        context_run_refs: ["run-1"],
        focus_refs: ["run-1.f1"],
      }),
      expect.anything(),
    );
  });

  it("历史简报首稿漏标引用，修订稿仍有局部数字错误时只复核所选事实", async () => {
    const test = harness([
      { ref: "e1", evidence: source("run-1", "old-op") },
      { ref: "e2", evidence: source("unused", "earlier-op") },
    ]);
    const submit = (body: string): Promise<unknown> =>
      runTool(createInquiryAnswerTool(), { document_kind: "report", body }, test.request);
    const draft = "# 经营简报\n\n甲行净利润下降5元。";
    const first = await submit(draft);
    expect(first).toHaveProperty("details.error_code", "ANALYSIS_REPORT_REFERENCE");
    expect(first).toHaveProperty("content.0.text", expect.stringContaining("14"));
    expect(test.analysisReport).not.toHaveBeenCalled();
    if (!first || typeof first !== "object" || !("details" in first)) throw new Error("缺少纠错回执");
    test.request.turnMessages = () =>
      Promise.resolve([{ ...failedAnswer, isError: true, details: first.details }]);
    test.analysisReport
      .mockRejectedValueOnce(new BackendApiError(422, "末段数字未核实", "ANALYSIS_REPORT_NUMBER"))
      .mockResolvedValueOnce({ ...test.reportResponse, partial_analysis: true });
    const body = "# 经营简报\n\n甲行净利润较同期变化{{e1.v1}}。\n\n另有损失999元。";
    const corrected = "# 经营简报\n\n甲行净利润较同期变化{{e1.v1}}。\n\n建议核对其他损失。";
    const result = await submitFinal(test, await submit(body), {body:corrected, document_kind:"report"});
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    expect(test.analysisReport.mock.calls[1]?.[0]).toMatchObject({
      run_refs: ["run-1"], context_run_refs: ["run-1"], focus_refs: ["run-1.f1"],
      summary: corrected.replace("e1.v1", "run-1.f1"), narrative_contract:"model_v1",
    });
    expect(result).toMatchObject({
      terminate: true, details: { public_answer: answer, partial_analysis: true },
    });
  });

  it.each(["已有结果可以参考。", "**关键数据**", "甲行{{e1.v99}}。"])("只读历史正文%s缺少有效引用时仍拒绝正式交付", async (body) => {
    const test = harness([{ ref: "e1", evidence: source("run-1", "old-op") }]);
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    const result: unknown = await runTool(
      createInquiryAnswerTool(),
      { body },
      test.request,
    );
    expect(result).toHaveProperty("details.error_code", "ANALYSIS_REPORT_REFERENCE");
    expect(result).not.toHaveProperty("terminate", true);
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  it.each(["inline", "prepared"])(
    "历史复用的%s图表依据进入报告选取，正文无需逐个复述机构",
    async (mode) => {
      const test = harness([{ ref: "e1", evidence: source("run-1", "old-op") }]);
      const selection = { type: "bar" as const, evidence_refs: ["run-1.f1", "run-1.f2"] };
      if (mode === "prepared") {
        test.request.turnMessages = () => Promise.resolve([{
          role: "toolResult",
          toolName: "analysis_chart",
          toolCallId: "chart",
          timestamp: 1,
          isError: false,
          content: [],
          details: {
            kind: "inquiry_chart",
            status: "succeeded",
            selection,
            source_refs: selection.evidence_refs,
            run_refs: ["run-1"],
          },
        }]);
      }

      const result = await executeInquiryReport({
        body: "甲行{{e1.v1}}。",
        ...(mode === "inline" ? { chart: selection } : {}),
      }, test.request);

      expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
        context_run_refs: ["run-1"],
        focus_refs: selection.evidence_refs,
        summary: "甲行{{run-1.f1}}。",
      });
      expect(result).toHaveProperty("details.report.charts[0].source_refs", selection.evidence_refs);
      expect(result).toHaveProperty("details.report.body_evidence", [
        { paragraph: 1, evidence_refs: ["run-1.f1"] },
      ]);
    },
  );

  it("图表使用真实引用及原始值，保持选择顺序且不另行查询", async () => {
    const test = harness();
    const result: unknown = await runTool(
      createInquiryReportTool(),
      {
        body: "甲行{{e1.v1}}、乙行{{e1.v2}}、丙行{{e1.v3}}。",
        chart: { type: "bar", evidence_refs: ["e1.v3", "e1.v1", "e1.v2"] },
      },
      test.request,
    );
    expect(result).toMatchObject({
      details: {
        report: {
          charts: [
            {
              type: "bar",
              unit: "元",
              source_refs: ["run-1.f3", "run-1.f1", "run-1.f2"],
              points: [
                { name: "丙行", value: "-1.00" },
                { name: "甲行", value: "-5.00" },
                { name: "乙行", value: "-3.25" },
              ],
            },
          ],
        },
      },
    });
    expect(test.analysisReport).toHaveBeenCalledOnce();
    expect(test.analysisExecute).not.toHaveBeenCalled();
    expect(test.queryMetric).not.toHaveBeenCalled();
  });

  it("拒绝图表的外部原子时保留已核验正文并说明缺口", async () => {
    const test = harness();
    const scope = "甲行 · 实际统计日已核实";
    test.analysisReport.mockResolvedValueOnce({
      ...test.reportResponse, public_answer: scope + "\n\n" + answer,
      report: {...test.reportResponse.report, presentation: {scope}},
    });
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行{{e1.v1}}。", chart: { type: "bar", evidence_refs: ["e1.v1", "foreign.f1"] } },
      test.request,
    );
    expect(result).toHaveProperty("details.status", "succeeded");
    expect(result).toHaveProperty("details.report.charts", []);
    expect(result).toHaveProperty("details.partial_analysis", true);
    expect(result).toHaveProperty("details.public_answer", expect.stringContaining(answer));
    expect(result).toHaveProperty("details.report.summary", answer);
    expect(result).toHaveProperty("details.report.presentation.scope", expect.stringContaining("图表"));
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({ run_refs: ["run-1"] });
  });
});

describe("增量正文预览", () => {
  function setup() {
    const test = harness();
    test.request.answerStream = { callSeq: 1, mode: "text" };
    test.analysisReport.mockImplementation((payload) =>
      Promise.resolve({
        kind: "analysis_report_preview",
        status: "succeeded",
        preview_text: String(payload.summary).replaceAll("{{run-1.f1}}", "-5.00元"),
      }),
    );
    return { ...test, preview: createInquiryReportPreview() };
  }

  it("同来源只核验新增完整段落，累计显示与完整正文一致", async () => {
    const test = setup();
    const first = "甲行{{e1.v1}}。";
    await test.preview(first, test.request);
    expect(await test.preview(first + "\n\n继续说明。", test.request)).toBe(
      "甲行-5.00元。\n\n继续说明。",
    );
    expect(test.analysisReport.mock.calls.map(([payload]) => payload.summary)).toEqual([
      "甲行{{run-1.f1}}。",
      "继续说明。",
    ]);
  });

  it("单换行追加列表重新核验累计正文，不重复拼接已显示内容", async () => {
    const test = setup();
    const first = "- 甲行{{e1.v1}}。";
    expect(await test.preview(first, test.request)).toBe("- 甲行-5.00元。");
    expect(await test.preview(first + "\n- 具体原因还需核实。", test.request)).toBe(
      "- 甲行-5.00元。\n- 具体原因还需核实。",
    );
    expect(test.analysisReport.mock.calls.map(([payload]) => payload.summary)).toEqual([
      "- 甲行{{run-1.f1}}。",
      "- 甲行{{run-1.f1}}。\n- 具体原因还需核实。",
    ]);
  });

  it("增量段保留缩进，不能把代码块或列表变成普通文字", async () => {
    const test = setup();
    await test.preview("甲行{{e1.v1}}。", test.request);
    await test.preview("甲行{{e1.v1}}。\n\n    说明", test.request);
    expect(test.analysisReport.mock.calls[1]?.[0].summary).toBe("    说明");
  });

  it("指标绑定失效不当作正文错误吞掉", async () => {
    const test = setup();
    await test.preview("甲行{{e1.v1}}。", test.request);
    const error = new BackendApiError(422, "绑定失效", "ANALYSIS_BINDING_INVALID");
    test.analysisReport.mockRejectedValue(error);
    await expect(test.preview("甲行{{e1.v1}}。\n\n说明。", test.request)).rejects.toBe(error);
  });

  it("新增来源或前文改写时重新核验全文", async () => {
    const test = setup();
    await test.preview("甲行{{e1.v1}}。", test.request);
    test.request.answerEvidence = () =>
      Promise.resolve([
        { ref: "e1", evidence: source() },
        { ref: "e2", evidence: source("run-2") },
      ]);
    await test.preview("甲行{{e1.v1}}。\n\n继续说明。", test.request);
    expect(test.analysisReport.mock.calls[1]?.[0].summary).toBe("甲行{{run-1.f1}}。\n\n继续说明。");
    await test.preview("改写{{e1.v1}}。\n\n继续说明。", test.request);
    expect(test.analysisReport.mock.calls[2]?.[0].summary).toBe("改写{{run-1.f1}}。\n\n继续说明。");
  });

  it("新调用不复用上次已核验前缀", async () => {
    const test = setup();
    await test.preview("甲行{{e1.v1}}。", test.request);
    test.request.answerStream = { callSeq: 2, mode: "text" };
    await test.preview("甲行{{e1.v1}}。\n\n继续说明。", test.request);
    expect(test.analysisReport.mock.calls[1]?.[0].summary).toBe("甲行{{run-1.f1}}。\n\n继续说明。");
  });

  it("历史焦点沿用全文引用，追加无引用的解释段仍能核验", async () => {
    const test = setup();
    test.request.answerEvidence = () =>
      Promise.resolve([{ ref: "e1", evidence: source("run-1", "old-op") }]);
    await test.preview("甲行{{e1.v1}}。", test.request);
    await test.preview("甲行{{e1.v1}}。\n\n具体原因还需核实。", test.request);
    expect(test.analysisReport.mock.calls[1]?.[0]).toMatchObject({
      summary: "具体原因还需核实。",
      focus_refs: ["run-1.f1"],
      context_run_refs: ["run-1"],
    });
  });

  it("已核验前文也不能绕过后续请求的权限检查", async () => {
    const test = setup();
    await test.preview("甲行{{e1.v1}}。", test.request);
    const error = new BackendApiError(403, "权限已变更", "FORBIDDEN");
    test.analysisReport.mockRejectedValueOnce(error);
    await expect(test.preview("甲行{{e1.v1}}。\n\n说明。", test.request)).rejects.toBe(error);
  });
});

describe("普通取值按逐项格式交付", () => {

  it.each([
    {unit: "万元", draft: "count|unit=户"},
    {unit: "户", draft: "money"},
    {unit: null, draft: "money"},
  ])("目录单位为 $unit 时，模型的 $draft 不决定源单位", async ({unit, draft}) => {
    const receipt = source();
    Object.assign(receipt.metric_descriptors[0]!, {unit, value_policy: "catalog_units_v1"});
    Object.assign(receipt.evidence_items[0]!, {unit});
    const test = harness([{ref: "e1", evidence: receipt}]);
    await executeInquiryReport({body: `本期为{{e1.v1|format=${draft}}}。`}, test.request);
    expect(test.analysisReport.mock.calls[0]![0]).not.toHaveProperty("value_formats");
  });

  it("旧证据的模型金额提示不能换算金额或传播到同项差额", async () => {
    const receipt = source();
    const hint = {topic: "deposits", metric_id: "balance"};
    Object.assign(receipt.metric_descriptors[0]!, {value_policy: "source_raw_v1", analysis_hint: hint});
    receipt.metric_descriptors.push(Object.assign({...receipt.metric_descriptors[0]!, code: "D"},
      {analysis_hint: {...hint, comparison: "yoy", comparison_role: "difference"}}));
    Object.assign(receipt.evidence_items[1]!, {metric_code: "D"});
    const test = harness([{ref: "e1", evidence: receipt}]);
    await executeInquiryReport({body: "本期{{e1.v1|format=money}}，同比变动{{e1.v2}}。"}, test.request);
    expect(test.analysisReport.mock.calls[0]![0].value_formats ?? []).not.toContainEqual(
      expect.objectContaining({kind: "money"}));
  });

  it("本轮取值只有未知编码的比例时，流式从首个可核验的引用开始", async () => {
    const receipt = source();
    Object.assign(receipt.metric_descriptors[0]!, {value_policy: "source_raw_v1", value_basis: "较同期增幅"});
    const test = harness([{ref: "e1", evidence: receipt}]);
    const preview = createInquiryReportPreview();
    test.analysisReport.mockResolvedValue({kind: "analysis_report_preview", status: "succeeded", preview_text: "已核验的原值。"});
    const heading = "统计日的变化如下。\n\n**同比增幅：下降**。";
    expect(await preview(heading, test.request, undefined, false)).toBeNull();
    expect(test.analysisReport).not.toHaveBeenCalled();
    expect(await preview(heading + "同比原值为{{e1.v1}}。", test.request, undefined, false)).toBe("已核验的原值。");
    expect(test.analysisReport.mock.calls[0]![0]).toMatchObject({value_refs: ["run-1.f1"]});

    // 增加有效金额也不能为草稿中的比例方向提供依据。
    receipt.metric_descriptors.push({...receipt.metric_descriptors[0]!, code: "A", value_basis: "当日数"});
    receipt.evidence_items[1]!.metric_code = "A";
    expect(await preview(heading, test.request, undefined, false)).toBeNull();
    expect(test.analysisReport).toHaveBeenCalledOnce();
  });

  it("服务端要求重读完整正文时，后续普通问数前缀不单独核验追加段落", async () => {
    const test = harness();
    const preview = createInquiryReportPreview();
    test.analysisReport.mockResolvedValue({kind: "analysis_report_preview", status: "succeeded", preview_text: "已核验。", requires_full_summary: true});
    const body = "净收入{{e1.v1}}。";
    await preview(body, test.request, undefined, false);
    await preview(body + "\n\n同期成本也有变化。", test.request, undefined, false);
    expect(test.analysisReport.mock.calls[1]![0].summary).toContain("净收入");
  });

  it("全金额观察取值的归因正文、预览和失败恢复同样限制归因", async () => {
    const test = harness();
    const body = "甲行{{e1.v1|format=money}}。";
    await executeInquiryReport({diagnosis: body}, test.request);
    await executeInquiryReport({diagnosis: body}, test.request, undefined, true);
    test.analysisReport.mockResolvedValue({kind: "analysis_report_preview", status: "succeeded", preview_text: "已核实。"});
    await createInquiryReportPreview()(body, test.request, undefined, false, "diagnosis");
    for (const [payload] of test.analysisReport.mock.calls) {
      expect(payload).toMatchObject({value_refs: ["run-1.f1"], presentation: {profile: "diagnostic"}});
    }
    expect(await createInquiryReportPreview()("下降主要受其他科目带动。", test.request, undefined, false, "diagnosis")).toBeNull();
    expect(test.analysisReport).toHaveBeenCalledTimes(3);
  });

  it("普通问数只在明确声明归因时传递现有 diagnostic 报告风格", async () => {
    const receipt = source();
    Object.assign(receipt.metric_descriptors[0]!, {
      value_basis: "较同期增幅", value_policy: "source_raw_v1", source_value_encoding: null,
    });
    const test = harness([{ref: "e1", evidence: receipt}]);
    const body = "净收入增幅为{{e1.v1}}。";
    await executeInquiryReport({body}, test.request);
    await executeInquiryReport({diagnosis: body}, test.request);
    const [normal, diagnostic] = test.analysisReport.mock.calls;
    expect(normal![0]).not.toHaveProperty("presentation");
    expect(diagnostic![0]).toMatchObject({value_refs: ["run-1.f1"], presentation: {profile: "diagnostic"}});
  });

  it.each(["raw", "ratio"])("%s 原值草稿携带未经核实的换算时，正式、预览与恢复都交由来源事实生成", async (kind) => {
    const receipt = source();
    Object.assign(receipt.evidence_items[0]!, { value_policy: "source_raw_v1" });
    const test = harness([{ref: "e1", evidence: receipt}]);
    const body = `指标原值为{{e1.v1|format=${kind}}}（即较上年同期下降约5.91%）。`;
    await executeInquiryReport({body}, test.request);
    await executeInquiryReport({body}, test.request, undefined, true);
    test.analysisReport.mockResolvedValue({kind: "analysis_report_preview", status: "succeeded", preview_text: "原值。"});
    await createInquiryReportPreview()(body, test.request, undefined, false);
    for (const [payload] of test.analysisReport.mock.calls) {
      expect(payload).toMatchObject({value_refs: ["run-1.f1"], value_formats: [{ref: "run-1.f1", kind: "raw"}]});
    }
  });

  it("同轮使用正式金额的 change 引用时，仍核对另一项编码未知的比例", async () => {
    const receipt = source();
    Object.assign(receipt.metric_descriptors[0]!, {
      value_basis: "较同期增幅", value_policy: "source_raw_v1", source_value_encoding: null,
    });
    receipt.metric_descriptors.push({...receipt.metric_descriptors[0]!, code: "D",
      binding_ref: "m2", name: "净收入金额较同期", value_basis: "较同期"});
    Object.assign(receipt.evidence_items[1]!, {metric_code: "D", metric_name: "净收入金额较同期"});
    const test = harness([{ref: "e1", evidence: receipt}]);
    const body = "净收入{{e1.v2|format=money|change}}，增幅{{e1.v1}}。";
    await executeInquiryReport({diagnosis: body}, test.request);
    expect(test.analysisReport.mock.calls[0]![0]).toMatchObject({
      value_refs: ["run-1.f2", "run-1.f1"], presentation: {profile: "diagnostic"},
    });
  });

  it.each(["", "|signed"])("未知编码的正式增幅使用普通引用 %s 时仍交付精确原值", async (modifier) => {
    const receipt = source();
    Object.assign(receipt.metric_descriptors[0]!, {
      value_basis: "较同期增幅", value_policy: "source_raw_v1", source_value_encoding: null,
    });
    const test = harness([{ref: "e1", evidence: receipt}]);
    const body = `指标为{{e1.v1${modifier}}}。\n\n换算后下降5.91%。`;
    await executeInquiryReport({body}, test.request);
    await executeInquiryReport({body}, test.request, undefined, true);
    test.analysisReport.mockResolvedValue({kind: "analysis_report_preview", status: "succeeded", preview_text: "原值。"});
    await createInquiryReportPreview()(body, test.request, undefined, false);
    for (const [payload] of test.analysisReport.mock.calls) {
      expect(payload).toMatchObject({value_refs: ["run-1.f1"], value_formats: [{ref: "run-1.f1", kind: "ratio"}]});
    }
  });

  it.each([
    {value_basis: "较同期增幅", source_value_encoding: "ratio"},
    {value_basis: "当日数", source_value_encoding: null},
  ])("已知编码和普通金额保持原有正文", async (metadata) => {
    const receipt = source();
    Object.assign(receipt.metric_descriptors[0]!, {value_policy: "source_raw_v1", ...metadata});
    const test = harness([{ref: "e1", evidence: receipt}]);
    await executeInquiryReport({body: "指标为{{e1.v1}}。"}, test.request);
    expect(test.analysisReport.mock.calls[0]![0]).not.toHaveProperty("value_refs");
    expect(test.analysisReport.mock.calls[0]![0]).not.toHaveProperty("value_formats");
  });

  it("流式补充换算句时重新核验累计事实，不接上未证实的句子", async () => {
    const receipt = source();
    Object.assign(receipt.metric_descriptors[0]!, {value_policy: "source_raw_v1"});
    const test = harness([{ref: "e1", evidence: receipt}]);
    const preview = createInquiryReportPreview();
    test.analysisReport.mockResolvedValue({
      kind: "analysis_report_preview", status: "succeeded", preview_text: "甲行的指标原值为-0.0591469949。",
      body_evidence: [{paragraph: 1, evidence_refs: ["run-1.f1"]}],
    });
    const body = "甲行原值{{e1.v1|format=raw}}。";
    const first = await preview(body, test.request, undefined, false);
    const second = await preview(body + "\n\n相当于下降约5.91%。", test.request, undefined, false);
    expect(second).toBe(first);
    expect(test.analysisReport.mock.calls[1]![0]).toMatchObject({
      value_refs: ["run-1.f1"], summary: "甲行原值{{run-1.f1}}。\n\n相当于下降约5.91%。",
    });
  });

  it("混合分析与正式目录的原值请求均保留源事实精度", async () => {
    const receipt = source();
    receipt.plan.steps[0]!.method = "ranking";
    Object.assign(receipt.evidence_items[0]!, {value_policy: "source_raw_v1"});
    const test = harness([{ref: "e1", evidence: receipt}]);
    await executeInquiryReport({body: "原值{{e1.v1|format=raw}}。"}, test.request, undefined, true);
    expect(test.analysisReport.mock.calls[0]![0]).toMatchObject({value_formats: [{ref: "run-1.f1", kind: "raw"}]});
    expect(test.analysisReport.mock.calls[0]![0]).not.toHaveProperty("value_refs");
    const historical = harness();
    await executeInquiryReport({body: "原值{{e1.v1|format=raw}}。"}, historical.request, undefined, true);
    expect(historical.analysisReport.mock.calls[0]![0]).toMatchObject({value_formats: [{ref: "run-1.f1", kind: "raw"}]});
    expect(historical.analysisReport.mock.calls[0]![0]).not.toHaveProperty("value_refs");
  });

  it("同一报告中的排名判断仍按分析正文交付", async () => {
    const receipt = source();
    receipt.plan.steps[0]!.method = "ranking";
    Object.assign(receipt.evidence_items[0]!, { value_policy: "source_raw_v1" });
    const test = harness([{ref: "e1", evidence: receipt}]);
    await executeInquiryReport({body: "原值{{e1.v1|format=raw}}，排名解读。"}, test.request);
    expect(test.analysisReport.mock.calls[0]![0]).not.toHaveProperty("value_refs");
  });
});
