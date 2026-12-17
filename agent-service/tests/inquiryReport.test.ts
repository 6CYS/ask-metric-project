import { describe, expect, it, vi } from "vitest";
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type AgentMessage,
} from "@earendil-works/pi-agent-core";
import { BackendApiError, type BackendClient } from "../src/backendClient.js";
import { catalogBindingView } from "../src/analysis/bindings.js";
import { historySources } from "../src/historySources.js";
import { observeRoundExecution, RoundExecution } from "../src/roundExecution.js";
import { createInquiryAnswerTool, inquiryAnswerAttempts } from "../src/inquiry/runtime.js";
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
import { createPartialAnalysisTool } from "../src/tools/partialAnalysis.js";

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
  const analysisExecute = vi.fn();
  const backend = { analysisReport, analysisExecute } as unknown as BackendClient;
  const request = testRequestContext(backend, new MemoryCommandBridge(), {
    originalMessage: "哪些机构的利润下降",
    answerEvidence: () => Promise.resolve(sources),
  });
  return { request, analysisReport, analysisExecute };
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

describe("从模型选择的事实交付普通对话", () => {
  it.each(["binding", "coordinate", "quantity"])("已答全时只对可判定的冲突要求局部修正 %s", async reason => {
    const t = harness();
    t.analysisReport.mockResolvedValueOnce({
      kind: "business_report", status: "succeeded", public_answer: answer, partial_analysis: false,
      result_completeness: "complete", report: {summary: answer, sections: []},
      unbound_paragraphs: [1], paragraph_feedback: {"1": [{reason, input_refs: ["run-1.f1"]}]},
      invalid_interpretations: [1], interpretation_issues: {"1": "unverified"},
    });
    const result = await executeInquiryReport({body:"{{e1.v1}}",charts:[]}, t.request);
    if (reason === "binding") {
      expect(result.details).toMatchObject({kind:"business_report", partial_analysis:false});
      expect(result.details).not.toHaveProperty("unbound_paragraphs");
      expect(result.details).not.toHaveProperty("invalid_interpretations");
    } else expect(result.details).toMatchObject({error_code:"ANALYSIS_REPORT_FORMAT"});
    expect(t.analysisReport).toHaveBeenCalledTimes(1);
  });
  it("比较只声明一次操作数，仍由后端按已选来源和原值复核", async () => {
    const test = harness();
    const tool = createInquiryReportTool();
    const question = "波动是否集中在到期日？";
    const approach = "将续作日和到期日对齐后再比较。";
    const plan = { question, approach };
    await runTool(tool, {
      body: "{{e1.v1|change}} {{e1.v2|change}}",
      interpretations: [
        {comparisons: [{input_refs: ["e1.v2", "e1.v1"], measure: "change", relation: "gt"}]},
        {purpose: "follow_up", evidence_refs: ["e1.v2"], investigation: plan},
      ],
      charts: [],
    }, test.request);
    expect(test.analysisReport).toHaveBeenCalledOnce();
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      summary: "{{run-1.f1|change}} {{run-1.f2|change}}",
      interpretations: [
        {evidence_refs: ["run-1.f2", "run-1.f1"], comparisons: [
          {input_refs: ["run-1.f2", "run-1.f1"], measure: "change", relation: "gt"},
        ]},
        {purpose: "follow_up", evidence_refs: ["run-1.f2"], investigation: plan},
      ],
    });
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("没有证据的文字不能从同一请求借用其他段的出处", async () => {
    const test = harness();
    const result: unknown = await runTool(createInquiryReportTool(), {
      body: "{{e1.v1}}", interpretations: [{text: "另一家机构表现较好。"}],
    }, test.request);
    expect(result).toHaveProperty("details.status", "succeeded");
    expect(test.analysisReport.mock.calls[0]?.[0]).not.toHaveProperty("interpretations");
    expect(JSON.stringify(test.analysisReport.mock.calls[0]?.[0])).not.toContain("另一家机构表现较好");
  });
});

describe("签发结果与旧版未核实报告隔离", () => {
  it("正文中未绑定的附带说明仅反馈对应段落，保留其他结论且不重新取数", async () => {
    const test = harness();
    test.analysisReport.mockResolvedValue({kind:"business_report", status:"succeeded",
      report:{summary:answer}, public_answer:answer, unbound_paragraphs:[2], partial_analysis:true});
    const result = await executeInquiryReport({body:"甲行{{e1.v1}}。\n\n核查客群构成。", charts:[]}, test.request);
    expect(result.details).toMatchObject({status:"ARGUMENT_ERROR", error_code:"ANALYSIS_REPORT_FORMAT"});
    expect(result.content[0]?.text).toContain("正文第2段");
    expect(test.analysisReport).toHaveBeenCalledOnce();
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });
  it.each([true, false])("仅可用原值能补齐的比较才占用纠错机会，可修正=%s", async repairable => {
    const test = harness();
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded",
      report: {summary: answer}, public_answer: answer, missing_comparison_count: 1,
      comparison_repairs: repairable ? [{input_refs: ["run-1.f1", "run-1.f2"], relation: "lt"}] : [],
      partial_analysis: true});
    const result = await executeInquiryReport({body: "{{e1.v1}}、{{e1.v2}}。", charts: []}, test.request);
    if (repairable) {
      expect(result.details).toMatchObject({status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_FORMAT"});
      expect(result.content[0]?.text).toMatch(/e1\.v1.*e1\.v2.*lt/);
      expect(result.content[0]?.text).not.toContain("run-1");
    } else {
      expect(result.details).toMatchObject({partial_analysis: true, public_answer: answer});
    }
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });
  it.each(["body", "note"])("纠错按实际引用顺序给出统计日和已核实关系，交付不保留纠错材料 %s", async where => {
    const test = harness();
    const response = {kind: "business_report", status: "succeeded",
      report: {summary: answer}, public_answer: answer, partial_analysis: true,
      ...(where === "body"
        ? {unbound_paragraphs: [2], paragraph_feedback: {"2": [
            {reason: "order", input_refs: ["run-1.f2", "run-1.f1"], relation: "gt"},
          ]}}
        : {invalid_interpretations: [2], interpretation_issues: {"2": "expression"},
          comparison_feedback: {"2": {"1": ["gt"]}}})};
    test.analysisReport.mockResolvedValue(response);
    const input = {
      body: "{{e1.v3}}。\n\n{{e1.v2}}、{{e1.v1}}。", charts: [],
      interpretations: [{text: "{{e1.v3}}", evidence_refs: ["e1.v3"]},
        {text: "不回显的原稿", evidence_refs: ["e1.v2", "e1.v1"],
          comparisons: [{input_refs: ["e1.v2", "e1.v1"], measure: "value" as const, relation: "gt" as const}]}],
    };
    const first = await executeInquiryReport(input, test.request);
    const hint = first.content[0]?.text;
    expect(hint).toContain("第2段");
    expect(hint).toMatch(/e1\.v2.*e1\.v1.*gt/u);
    expect(hint).toContain("2026-08-27");
    expect(hint).not.toMatch(/run-1|e1\.v3|不回显的原稿|第1段/u);
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    test.analysisReport.mockResolvedValue({...response, comparison_repairs: [
      {input_refs: ["run-1.f2", "run-1.f1"], relation: "gt"},
    ]});
    const last = await executeInquiryReport(input, test.request);
    expect(last.details).toMatchObject({partial_analysis: true, public_answer: answer});
    expect(last.details).not.toHaveProperty("comparison_feedback");
    expect(last.details).not.toHaveProperty("comparison_repairs");
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it.each(["paragraphs", "paragraph_and_note", "notes", "same_note", "different_basis"])(
    "反序比较只提示一次原值关系，各自保留错误位置及绝对值依据 %s", async mode => {
      const test = harness();
      const body = mode.startsWith("paragraph");
      const signed = {input_refs: ["e1.v1", "e1.v2"], measure: "value" as const, relation: "gt" as const};
      const reverse = {...signed, input_refs: ["e1.v2", "e1.v1"], relation: "lt" as const};
      const note = {evidence_refs: signed.input_refs, comparisons: [signed]};
      const notes = mode === "paragraphs" ? [] : mode === "paragraph_and_note"
        ? [{...note, comparisons: [{...reverse, relation: "gt" as const}]}] : mode === "notes"
        ? [note, {...note, comparisons: [reverse]}]
        : [{...note, comparisons: [signed, mode === "different_basis" ?
          {...reverse, measure: "magnitude" as const, relation: "gt" as const} : reverse]}];
      const first = {reason: "order", input_refs: ["run-1.f1", "run-1.f2"], relation: "lt"};
      const second = {...first, input_refs: [...first.input_refs].reverse(), relation: "gt"};
      test.analysisReport.mockResolvedValue({
        kind: "business_report", status: "succeeded", report: {summary: answer},
        public_answer: answer, partial_analysis: true,
        ...(body ? {unbound_paragraphs: mode === "paragraphs" ? [1, 2] : [1],
          paragraph_feedback: {"1": [first], "2": [second]}} : {}),
        invalid_interpretations: notes.map((_, i) => i + 1),
        interpretation_issues: {"1": body ? "expression" : "comparison", "2": "comparison"},
        comparison_feedback: {"1": {"1": [body ? "gt" : "lt"],
          "2": [mode === "different_basis" ? "lt" : "gt"]}, "2": {"1": ["gt"]}},
      });
      const result = await executeInquiryReport({
        body: "{{e1.v1}}、{{e1.v2}}。\n\n{{e1.v2}}、{{e1.v1}}。", interpretations: notes,
      }, test.request);
      const hint = result.content[0]?.text ?? "";
      expect(hint.match(/\b(?:lt|gt)\b/gu)).toHaveLength(mode === "different_basis" ? 2 : 1);
      if (mode === "paragraphs") expect(hint).toContain("正文第2段");
      if (mode === "notes") expect(hint).toContain("第1、2段");
      if (mode === "same_note" || mode === "different_basis") expect(hint).toContain("第2项");
      if (mode === "paragraph_and_note") expect(hint).toContain("interpretations 第1段");
      expect(hint).not.toContain("run-1");
    },
  );

  it("正文和比较同时有误时在同一次纠错中给出段号和可用操作数", async () => {
    const test = harness();
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded",
      report: {summary: answer}, public_answer: answer, unbound_paragraphs: [2],
      missing_comparison_count: 1, partial_analysis: true,
      comparison_repairs: [{input_refs: ["run-1.f1", "run-1.f2"], relation: "lt"}]});
    const result = await executeInquiryReport({body: "{{e1.v1}}、{{e1.v2}}。\n\n判断待补。", charts: []}, test.request);
    expect(result.content[0]?.text).toContain("正文第2段");
    expect(result.content[0]?.text).toMatch(/e1\.v1.*e1\.v2.*lt/);
    expect(result.content[0]?.text).not.toContain("run-1");
    expect(test.analysisReport).toHaveBeenCalledOnce();
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });
  it("正文纠错只带受影响的短引用，同证据重交保留部分报告，无第二轮改写", async () => {
    const test = harness();
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded",
      report: {summary: answer}, public_answer: answer, partial_analysis: true,
      unbound_paragraphs: [2], paragraph_feedback: {2: [
        {reason: "quantity", input_refs: ["run-1.f2", "unknown-internal"]},
      ]}});
    const input = {body: "{{e1.v1}}。\n\n内部原句与{{e1.v2}}。", charts: []};
    const first = await executeInquiryReport(input, test.request);
    const hint = first.content[0]?.text;
    expect(hint).toMatch(/正文第2段.*e1\.v2.*数量/);
    expect(hint).not.toMatch(/run-1|e1\.v1|内部原句|unknown-internal/);
    test.request.turnMessages = () => Promise.resolve([{...failedAnswer, details: first.details}]);
    const final = await executeInquiryReport(input, test.request);
    expect(final.details).toMatchObject({kind: "business_report", partial_analysis: true, public_answer: answer});
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("区分撤销的计算与有计算却无依据的判断，不要求重写其他段", async () => {
    const test = harness();
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded",
      report: {summary: answer}, public_answer: answer, partial_analysis: true,
      unbound_paragraphs: [1, 3], paragraph_feedback: {
        1: [{reason: "invalid_calculation", input_refs: []}],
        3: [{reason: "calculation", input_refs: ["run-1.f2"]}],
      }});
    const result = await executeInquiryReport({
      body: "{{e1.v1}}。\n\n{{e1.v3}}。\n\n{{e1.v2}}。", charts: [],
    }, test.request);
    const hint = result.content[0]?.text;
    expect(hint).toMatch(/正文第1段.*原值复核.*正文第3段.*e1\.v2.*判断/);
    expect(hint).not.toMatch(/正文第2段|e1\.v3|run-1/);
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });
  it("单次报告签发后直接交付，不发起第二次审核", async () => {
    const test = harness();
    const result = await executeInquiryReport({body: "余额为{{e1.v1}}。", charts: []}, test.request);
    expect(result.content[0]?.text).toBe(answer);
    expect(test.analysisReport).toHaveBeenCalledOnce();
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it.each([false, true])("旧报告仍待核实时普通和恢复交付均禁止发布，恢复=%s", async fallback => {
    const test = harness();
    test.analysisReport.mockResolvedValue({
      kind: "business_report", status: "succeeded", public_answer: answer,
      report: {summary: answer}, interpretation_verification: "pending",
    });
    const result = await executeInquiryReport({body: "余额为{{e1.v1}}。", charts: []}, test.request, undefined, fallback);
    expect(result.content[0]?.text).not.toContain(answer);
    expect(result.details).not.toHaveProperty("public_answer");
  });
});

describe("已执行查询方案的结构报告", () => {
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
      scope: "甲行", document_kind: "report", document_title: "盈利专题", default_result_view: "table",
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

  it.each(["filter","observe"])("仅明确要求筛选家数时才压缩名单且保留实际来源 %s",async method=>{
    const query=queryReceipt(["A","B"]);
    query.evidence.plan.steps.forEach(step=>{step.method=method;});
    query.message.details={...query.evidence,inquiry_target_snapshot:target,inquiry_filter_output:"count"};
    const f=withQueries([query]);
    const tool=createInquiryReportTool();
    const result: unknown = await runTool(tool,{body:"{{e1.v1}}"},f.request);
    expect(result).not.toMatchObject({isError:true});
    const payload=f.analysisReport.mock.calls[0]?.[0];
    expect(payload?.run_refs).toEqual([query.evidence.run_ref]);
    if (method==="filter") expect(payload?.presentation).toMatchObject({filter_output:"count"});
    else expect(payload?.presentation).toBeUndefined();
  });

  it.each([true, false])("纠错耗尽只为明确孰高的目标保留已核验关系 %s", async ordered => {
    const query = queryReceipt(["A", "B"]);
    const metric = {metric_code: "P", ...(ordered ? {relation: "order"} : {})};
    query.message.details = {...query.evidence, inquiry_target_snapshot: {...target, required_metrics: [metric]}};
    const {request, analysisReport, analysisExecute} = withQueries([query]);
    const input = {body: "甲行{{e1.v1}}，乙行{{e1.v2}}。", charts: []};
    await executeInquiryReport(input, request);
    request.turnMessages = () => Promise.resolve([query.message, failedAnswer]);
    await executeInquiryReport(input, request);
    expect(analysisReport).toHaveBeenCalledTimes(2);
    const [first, last] = analysisReport.mock.calls;
    expect(first?.[0]).not.toHaveProperty("preserve_valid_conclusions");
    expect(last?.[0].preserve_valid_conclusions === true).toBe(ordered);
    expect(last?.[0].required_observations).toEqual(first?.[0].required_observations);
    expect(last?.[0]).not.toHaveProperty("fallback");
    expect(analysisExecute).not.toHaveBeenCalled();
  });

  it.each(["available", "before", "during"])("报告核验前后共用同一纠错时限 %s", async phase => {
    const query = queryReceipt(["A", "B"]);
    query.message.details = {...query.evidence, inquiry_target_snapshot: {
      ...target, required_metrics: [{metric_code: "P", relation: "order"}],
    }};
    const {request, analysisReport, analysisExecute} = withQueries([query]);
    let elapsed = phase === "before" ? 92 : 80;
    const round = new RoundExecution(
      {request_id: "req", operation_id: request.operationId}, 0, undefined, () => elapsed, false, 100,
    );
    const input = {body: "甲行{{e1.v1}}，乙行{{e1.v2}}。", charts: [], interpretations: [
      {purpose: "follow_up" as const, text: "拟调查", evidence_refs: ["e1.v1"]},
    ]};
    analysisReport.mockImplementation(() => {
      if (phase === "during") elapsed = 92;
      return Promise.resolve({kind: "business_report", status: "succeeded", public_answer: answer,
        partial_analysis: true, invalid_interpretations: [1], interpretation_issues: {"1": "unverified"},
        report: {summary: answer, body_evidence: [
          {paragraph: 1, evidence_refs: [query.evidence.run_ref + ".f1"]},
        ]}});
    });
    const result = await observeRoundExecution(round, () => executeInquiryReport(input, request));
    if (phase === "available")
      expect(result.details).toMatchObject({error_code: "ANALYSIS_REPORT_FORMAT"});
    else expect(result.details).toMatchObject({kind: "business_report", partial_analysis: true});
    expect(analysisReport.mock.calls[0]?.[0].preserve_valid_conclusions === true).toBe(phase === "before");
    expect(analysisReport).toHaveBeenCalledOnce();
    expect(analysisExecute).not.toHaveBeenCalled();
  });

  it.each(["ordered", "list", "no_pair", "expired", "revoked", "pending"])(
    "签发跨过纠错时限时只交由后端完成可核实的必答关系 %s", async variant => {
      const query = queryReceipt(["A", "B"]);
      const metric = {metric_code: "P", ...(variant === "list" ? {} : {relation: "order"})};
      query.message.details = {...query.evidence, inquiry_target_snapshot: {...target, required_metrics: [metric]}};
      const {request, analysisReport, analysisExecute} = withQueries([query]);
      let elapsed = 8800;
      const round = new RoundExecution(
        {request_id: "req", operation_id: request.operationId}, 0, undefined, () => elapsed, false, 10000,
      );
      const partial = {
        kind: "business_report", status: "succeeded", public_answer: answer,
        partial_analysis: true, missing_comparison_count: 1, report: {summary: answer},
        comparison_repairs: variant === "no_pair" ? [] : [
          {input_refs: [query.evidence.run_ref + ".f1", query.evidence.run_ref + ".f2"], relation: "lt"},
        ],
      };
      analysisReport.mockImplementationOnce(() => {
        elapsed = variant === "expired" ? 10000 : 9400;
        return Promise.resolve(partial);
      });
      if (variant === "revoked")
        analysisReport.mockRejectedValueOnce(new BackendApiError(403, "权限变化", "ANALYSIS_FORBIDDEN"));
      else analysisReport.mockResolvedValueOnce({
        kind: "business_report", status: "succeeded", partial_analysis: false,
        public_answer: "甲行低于乙行。", report: {summary: "甲行低于乙行。"},
        ...(variant === "pending" ? {interpretation_verification: "pending"} : {}),
      });
      const input = {body: "甲行{{e1.v1}}，乙行{{e1.v2}}。", charts: []};
      const result = observeRoundExecution(round, () => executeInquiryReport(input, request));
      if (variant === "revoked") await expect(result).rejects.toMatchObject({status: 403});
      else if (variant === "pending") expect((await result).details).toMatchObject({status: "error"});
      else expect((await result).details).toMatchObject(variant === "ordered"
        ? {public_answer: "甲行低于乙行。", partial_analysis: false}
        : {public_answer: answer, partial_analysis: true});
      const repeated = ["ordered", "revoked", "pending"].includes(variant);
      expect(analysisReport).toHaveBeenCalledTimes(repeated ? 2 : 1);
      if (repeated) expect(analysisReport.mock.calls[1]?.[0]).toEqual({
        ...analysisReport.mock.calls[0]?.[0], preserve_valid_conclusions: true,
      });
      expect(analysisExecute).not.toHaveBeenCalled();
    },
  );

  it("只传递用户目标中的机构，不将交叉取证的机构作为必答项", async () => {
    const test = withQueries([queryReceipt(["A", "B", "C"])]);
    await executeInquiryReport({body:"甲行{{e1.v1}}，乙行{{e1.v2}}。"}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0].requested_org_codes).toEqual(["A", "B"]);
  });

  it("取到正式变化额仍缺增量的跨期比较时，保留补查要求和原查询的来源", async () => {
    const query = queryReceipt(["A"]);
    query.message.details = {
      ...query.evidence,
      metric_descriptors: [{...query.evidence.metric_descriptors[0], value_basis:"较同期", comparison_period:"yoy", base_metric_code:"profit"}],
      tasks: [{ task_id: "t1", result_id: "r1", status: "succeeded" }],
      inquiry_target_snapshot: {
        ...target,
        organizations: { codes: ["A"], names: ["甲行"] },
        required_metrics: [{ metric_code: "P", comparisons: ["yoy"] }],
      },
    };
    const test = withQueries([query]);
    const result = await executeInquiryReport({ body: "甲行{{e1.v1}}。" }, test.request);
    expect(result.details).toMatchObject({
      error_code: "INQUIRY_TARGET_INCOMPLETE",
      retryable: true,
      target_coverage: {
        complete: false,
        required_observations: [{ metric_code: "P", comparisons: ["yoy"] }],
        missing_queries: [{ org_code: "A", metric_codes: ["P"], missing_comparisons:[{metric_code:"P",periods:["yoy"]}] }],
      },
    });
    const sources = historySources([query.message.details, result.details], () => {
      throw new Error("HISTORY_SCOPE_UNAVAILABLE");
    });
    expect([...sources.tasks]).toEqual([["t1", "r1"]]);
    expect(sources.organizationScopes).toContainEqual(["A"]);
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  it("动态机构范围不要求逐家展示取证结果", async () => {
    const query = queryReceipt(["A", "B"]);
    const organizations = {
      ...target.organizations,
      scope: {kind: "authorized_cohort", cohort: "rural_commercial_banks"},
    };
    query.message.details = {
      ...query.evidence, inquiry_target_snapshot: {...target, organizations},
    };
    const test = withQueries([query]);
    await executeInquiryReport({body: "甲行{{e1.v1}}，乙行{{e1.v2}}。"}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).not.toHaveProperty("requested_org_codes");
  });

  const diagnosis = "甲行净利润较同期{{e1.v1|change}}。";
  function lineageInquiry(question: string, attributionRequest?: string) {
    const query = queryReceipt(["A", "B"]);
    query.message.details = {...query.evidence, inquiry_target_snapshot: {...target, sourceQuestion: question},
      ...(attributionRequest ? {inquiry_attribution_request: attributionRequest} : {})};
    const test = withQueries([query]);
    test.request.originalMessage = question;
    return test;
  }

  it.each(["breakdown", "contribution"])("分项和贡献只继承本轮已确认的调查目标 %s", async goal => {
    const query = queryReceipt(["A", "B"]);
    query.message.details = {...query.evidence, inquiry_target_snapshot: target,
      inquiry_attribution_request: "检查变化", inquiry_attribution_goal: goal,
      inquiry_attribution_anchors: [{metric_code: "P", org_code: "A", date: query.evidence.analysis_date}]};
    const test = withQueries([query]);
    for (const recover of [false, true]) {
      await executeInquiryReport({diagnosis}, test.request, undefined, recover, undefined, recover);
      expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
        attribution_goal: goal, presentation: {profile: "diagnostic"},
        attribution_refs: [query.evidence.run_ref + ".f1"],
      });
    }
  });

  it.each(["direct", "base", "other"])("普通观察只绑定目标指定的同期间正式差额 %s", async variant => {
    const query = queryReceipt(["A"]);
    const metric = variant === "direct" ? {metric_code: "P"} : {
      metric_code: "profit", comparisons: [variant === "base" ? "yoy" : "mom"],
    };
    const current = {...target, organizations: {codes: ["A"], names: ["甲行"]}, required_metrics: [metric]};
    query.evidence.metric_descriptors = query.evidence.metric_descriptors.map(m =>
      ({...m, value_basis: "较同期", base_metric_code: "profit"}));
    query.message.details = {...query.evidence, inquiry_target_snapshot: current,
      inquiry_attribution_request: "核对分项", inquiry_attribution_goal: "breakdown"};
    const test = withQueries([query]);
    await executeInquiryReport({diagnosis}, test.request, undefined, true, undefined, true);
    const refs = test.analysisReport.mock.lastCall?.[0].attribution_refs;
    expect(refs).toEqual(variant === "other" ? undefined : [query.evidence.run_ref + ".f1"]);
  });

  it.each(["cause", "breakdown", "contribution"])("超时不能将调查目标当成普通报数 %s", async goal => {
    const query = queryReceipt(["A"]);
    const current = {...target, organizations: {codes: ["A"], names: ["甲行"]}};
    query.evidence.evidence_items = query.evidence.evidence_items.slice(0, 1);
    query.message.details = {...query.evidence, inquiry_target_snapshot: current,
      inquiry_attribution_request: "继续分析", inquiry_attribution_goal: goal};
    const test = withQueries([query]);
    test.request.executionFlow = "inquiry_v1";
    await runTool(createPartialAnalysisTool(), {reason: "model_timeout"}, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      attribution_goal: goal, fallback: true, concise_incomplete: true, fallback_summary: true,
    });
  });

  const interpretation = {text: "利润同比承压，需结合收支明细核查变化来源。", evidence_refs: ["e1.v1"]};

  it("核查对象随原值交给后端独立核验，不扩大事实范围或自动发起补查", async () => {
    const test = harness();
    const tool = createInquiryReportTool();
    const note = {purpose: "follow_up", evidence_refs: ["e1.v1"], followup_codes: ["next-a", "next-b"]};
    await runTool(tool, {diagnosis, interpretations: [note]}, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      run_refs: ["run-1"], value_refs: ["run-1.f1"],
      interpretations: [{...note, evidence_refs: ["run-1.f1"]}],
    });
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("归因正式交付逐段保留模型业务解读，仅将正文事实短引用还原", async () => {
    const test = lineageInquiry("为什么下降？", "追查原因");
    const tool = createInquiryReportTool();
    const {interpretations} = tool.parameters.properties;
    expect(interpretations).toMatchObject({maxItems: 8, items: {
      additionalProperties: false,
      properties: {
        text: {minLength: 1, maxLength: 1000},
        evidence_refs: {minItems: 1, maxItems: 20},
        comparisons: {maxItems: 20, items: {additionalProperties: false, properties: {
          input_refs: {minItems: 1, maxItems: 2},
        }}},
      },
    }});
    await runTool(tool, {diagnosis, interpretations: [interpretation]}, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      summary: "甲行净利润较同期{{run-A-B-2026-08-27.f1|change}}。",
      interpretations: [{text: interpretation.text, evidence_refs: ["run-A-B-2026-08-27.f1"]}],
    });
  });

  it("业务解读不能单独交付，越界项仅供后端逐段核验留痕，不扩大取证范围", async () => {
    const reference = {...source("reference"), inquiry_scope_role: "reference" as const};
    const test = harness([{ref: "e1", evidence: source()}, {ref: "e2", evidence: reference}]);
    const interpretations = [interpretation, {...interpretation, evidence_refs: ["e2.v1", "e1.v9"]}];
    const result = await executeInquiryReport({interpretations}, test.request);
    expect(result.details).toMatchObject({status: "ARGUMENT_ERROR"});
    expect(test.analysisReport).not.toHaveBeenCalled();

    await executeInquiryReport({diagnosis, interpretations}, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      summary: "甲行净利润较同期{{run-1.f1|change}}。",
      run_refs: ["run-1"], context_run_refs: [], value_refs: ["run-1.f1"],
      interpretations: [
        {...interpretation, evidence_refs: ["run-1.f1"]},
        {...interpretation, evidence_refs: ["reference.f1", "e1.v9"]},
      ],
    });
  });

  it("解读局部不合规只请求一次模型校正，后续保留已验证报告", async () => {
    const test = harness();
    const verified = {kind: "business_report", status: "succeeded", public_answer: answer,
      invalid_interpretations: [2], report: {summary: answer, sections: [], body_evidence: []}};
    test.analysisReport.mockResolvedValue(verified);
    const input = {diagnosis, interpretations: [interpretation, {...interpretation, text: "占比70%"}]};
    test.request.turnMessages = () => Promise.resolve([]);
    const first = await executeInquiryReport(input, test.request);
    expect(first.details).toMatchObject({status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_FORMAT"});
    expect(first.content[0]?.text).toContain("第2段");
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    const result = await executeInquiryReport(input, test.request);
    expect(result.details).toMatchObject({kind: "business_report", public_answer: answer});
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("解读引用了只在未选正文里的跨日事实时指出短引用，不泄露长引用或指定正确日期", async () => {
    const query = queryReceipt(["A", "B"]);
    const facts = query.evidence.evidence_items;
    Object.assign(facts[1]!, {org_code: "A", date: "2026-07-31"});
    query.message.details = {...query.evidence, inquiry_target_snapshot: target, inquiry_attribution_request: "说明原因"};
    const test = withQueries([query]);
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", public_answer: answer,
      invalid_interpretations: [2], report: {summary: answer, sections: [], body_evidence: []}});
    const result = await executeInquiryReport({
      diagnosis, body: "甲行净利润{{e1.v1}}，另一期{{e1.v2}}。",
      interpretations: [interpretation, {...interpretation, evidence_refs: ["e1.v1", facts[1]!.ref, "internal-unknown"]}],
    }, test.request);
    expect(test.analysisReport.mock.lastCall?.[0].summary).not.toContain(facts[1]!.ref);
    const hint = result.content[0]?.text ?? "";
    expect(hint).toContain("第2段");
    expect(hint).toMatch(/e1\.v2[^。]*不在[^。]*diagnosis/);
    expect(hint).not.toContain("统计日不同");
    expect(hint).not.toMatch(/run-|internal-unknown|2026-/);
    expect(hint.length).toBeLessThan(450);
    expect(test.analysisReport).toHaveBeenCalledOnce();
  });

  it("跨基期综述不在客户端判错，比较关系按后端回执局部校正", async () => {
    const test = harness();
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", public_answer: answer,
      invalid_interpretations: [1], interpretation_issues: {"1": "comparison"},
      report: {summary: answer, sections: [], body_evidence: []}});
    const result = await executeInquiryReport({
      diagnosis: "{{e1.v1}}、{{e1.v2}}。",
      interpretations: [{...interpretation, evidence_refs: ["e1.v1", "e1.v2"]}],
    }, test.request);
    const hint = result.content[0]?.text ?? "";
    expect(hint).toContain("comparisons");
    expect(hint).not.toMatch(/基期不同|机构不同|run-/);
  });

  it("模型选定本轮一对待比原值即可交付，后端按原顺序核算，不要求附带猜测方向", async () => {
    const query = queryReceipt(["A", "B"]);
    const goal = {metric_code:"P", relation:"order"};
    query.message.details = {...query.evidence, inquiry_target_snapshot:{...target, required_metrics:[goal]}};
    const test = withQueries([query]);
    await executeInquiryReport({interpretations:[{comparisons:[{input_refs:["e1.v2", "e1.v1"], measure:"value"}]}],
      charts:[]}, test.request);
    const payload = test.analysisReport.mock.lastCall?.[0];
    const refs = ["run-A-B-2026-08-27.f2", "run-A-B-2026-08-27.f1"];
    expect(payload?.summary).toBe(refs.map(r => "{{"+r+"}}").join(" "));
    expect(payload?.interpretations).toEqual([{evidence_refs:refs, comparisons:[{input_refs:refs, measure:"value"}]}]);
    expect(payload?.required_observations).toMatchObject([{...goal, org_codes:target.organizations.codes}]);
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it.each(["unknown", "stale", "other", "undeclared"])("省略正文不能借比较代选未授权或未选的操作数 %s", async variant => {
    const query = queryReceipt(["A", "B"]);
    if (variant === "stale") Object.assign(query.evidence, {inquiry_scope_role:"reference"});
    if (variant === "other") Object.assign(query.evidence.evidence_items[1] ?? {}, {org_code:"C"});
    const test = withQueries([query]);
    await executeInquiryReport({interpretations:[{
      ...(variant === "undeclared" ? {evidence_refs:["e1.v1"]} : {}),
      comparisons:[{input_refs:["e1.v1", variant === "unknown" ? "e1.v7" : "e1.v2"], measure:"value"}],
    }], charts:[]}, test.request);
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  it.each(["selected","unknown","other","implicit","prose","direction"])(
    "选值段不要求重复列出另一组已声明操作数，不升级说明或方向 %s",async variant => {
      const query = queryReceipt(["A","B"]);
      const test = withQueries([query]);
      const operand = variant === "other" ? "e1.v3" : variant === "unknown" ? "e1.v9" : "e1.v1";
      const result = await executeInquiryReport({body:variant === "prose" ? "乙行{{e1.v2}}。" :
        variant === "direction" ? "{{e1.v2|direction}}" : "{{e1.v2}}",
        interpretations:[{...(variant === "implicit" ? {evidence_refs:["e1.v2"]} : {}),
          comparisons:[{input_refs:[operand,"e1.v2"], measure:"value"}]}], charts:[]}, test.request);
      const summary = test.analysisReport.mock.lastCall?.[0].summary;
      if (variant === "selected") {
        expect(result.details).toMatchObject({kind:"business_report"});
        expect(summary).toBe("{{run-A-B-2026-08-27.f2}}\n\n{{run-A-B-2026-08-27.f1}}");
      } else {
        expect(summary ?? "").not.toContain(".f1");
        expect(summary ?? "").not.toContain(".f3");
        expect(summary ?? "").not.toContain("e1.v9");
      }
    });

  it("普通比较只还原已给出的引用与操作数，不改写表达或用解读扩大正文范围", async () => {
    const test = harness();
    await executeInquiryReport({
      body: "甲行{{e1.v1}}，乙行{{e1.v2}}。",
      interpretations: [{
        text: "甲行{{e1.v1}}低于乙行{{e1.v2}}。", evidence_refs: ["e1.v1", "e1.v2"],
        comparisons: [{measure: "value", relation: "lt", input_refs: ["e1.v1", "e1.v2"]}],
      }, {text: "待查{{e1.v9|change}}。", evidence_refs: ["e1.v9"]}],
    }, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      summary: "甲行{{run-1.f1}}，乙行{{run-1.f2}}。",
      interpretations: [{
        text: "甲行{{run-1.f1}}低于乙行{{run-1.f2}}。", evidence_refs: ["run-1.f1", "run-1.f2"],
        comparisons: [{measure: "value", relation: "lt", input_refs: ["run-1.f1", "run-1.f2"]}],
      }, {text: "待查{{e1.v9|change}}。", evidence_refs: ["e1.v9"]}],
    });
  });

  it("单独声明操作数及关系即可送交核实，无需重复撰写同一结论", async () => {
    const test = harness();
    await executeInquiryReport({
      body: "{{e1.v1}}、{{e1.v2}}。",
      interpretations: [{
        evidence_refs: ["e1.v1", "e1.v2"],
        comparisons: [{input_refs: ["e1.v1", "e1.v2"], measure: "value", relation: "lt"}],
      }],
    }, test.request);
    expect(test.analysisReport.mock.lastCall?.[0].interpretations).toEqual([{
      evidence_refs: ["run-1.f1", "run-1.f2"],
      comparisons: [{input_refs: ["run-1.f1", "run-1.f2"], measure: "value", relation: "lt"}],
    }]);
  });

  it.each([true, false])("比较反馈按操作数原顺序给出一次，绑定完整=%s", async complete => {
    const test = harness();
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded",
      report: {summary: answer}, public_answer: answer, partial_analysis: true,
      invalid_interpretations: [1], interpretation_issues: {"1": "comparison"},
      comparison_feedback: {"1": {"1": complete ? ["gt"] : []}}, missing_comparison_count: 1,
      comparison_repairs: [{input_refs: ["run-1.f1", "run-1.f2"], relation: "lt"}]});
    const result = await executeInquiryReport({
      body: "{{e1.v1}}、{{e1.v2}}。",
      interpretations: [{
        evidence_refs: complete ? ["e1.v1", "e1.v2"] : ["e1.v1"],
        comparisons: [{input_refs: ["e1.v2", "e1.v1"], measure: "value", relation: "lt"}],
      }],
    }, test.request);
    const hint = result.content[0]?.text;
    expect(hint).toMatch(/第1项.*e1\.v2.*e1\.v1.*gt/);
    expect(hint).not.toMatch(/run-1|\blt\b|不可比/);
    if (!complete) expect(hint).toMatch(/补齐.*evidence_refs.*e1\.v2/);
  });

  it.each([true, false])("正式增幅比较的量纲与缺失引用在同轮反馈，绑定完整=%s", async complete => {
    const test = harness();
    test.analysisReport.mockResolvedValue({
      kind: "business_report", status: "succeeded", report: {summary: answer}, public_answer: answer,
      invalid_interpretations: [1], interpretation_issues: {"1": "comparison"},
      comparison_feedback: {"1": {"1": []}}, missing_comparison_count: 1,
      comparison_repairs: [{input_refs: ["run-1.f1", "run-1.f2"], relation: "lt", measure: "rate"}],
    });
    const result = await executeInquiryReport({
      body: "{{e1.v1}}、{{e1.v2}}。", interpretations: [{
        evidence_refs: complete ? ["e1.v1", "e1.v2"] : ["e1.v1"],
        comparisons: [{input_refs: ["e1.v2", "e1.v1"], measure: "value", relation: "lt"}],
      }],
    }, test.request);
    const hint = result.content[0]?.text;
    expect(hint).toMatch(/第1项.*e1\.v2.*e1\.v1.*measure=rate.*gt/u);
    expect(hint).not.toMatch(/run-1|\blt\b|不可比/u);
    if (!complete) expect(hint).toContain("补齐 evidence_refs 中的e1.v2");
  });

  it("未声明比较时也提示使用正式率的口径", async () => {
    const test = harness();
    test.analysisReport.mockResolvedValue({
      kind: "business_report", status: "succeeded", report: {summary: answer}, public_answer: answer,
      missing_comparison_count: 1,
      comparison_repairs: [{input_refs: ["run-1.f1", "run-1.f2"], relation: "lt", measure: "rate"}],
    });
    const result = await executeInquiryReport({body: "{{e1.v1}}、{{e1.v2}}。"}, test.request);
    expect(result.content[0]?.text).toMatch(/e1\.v1 与 e1\.v2.*measure=rate.*lt/u);
  });

  it.each([true, false])("普通占比不能误用增幅，提示补交原值比较，绑定完整=%s", async complete => {
    const test = harness();
    test.analysisReport.mockResolvedValue({
      kind: "business_report", status: "succeeded", report: {summary: answer}, public_answer: answer,
      invalid_interpretations: [1], interpretation_issues: {"1": "comparison"},
      comparison_feedback: {"1": {"1": []}}, missing_comparison_count: 1,
      comparison_repairs: [{input_refs: ["run-1.f1", "run-1.f2"], relation: "lt"}],
    });
    const result = await executeInquiryReport({
      body: "{{e1.v1}}、{{e1.v2}}。", interpretations: [{
        evidence_refs: complete ? ["e1.v1", "e1.v2"] : ["e1.v1"],
        comparisons: [{input_refs: ["e1.v2", "e1.v1"], measure: "rate", relation: "lt"}],
      }],
    }, test.request);
    const hint = result.content[0]?.text;
    expect(hint).toContain("measure=value");
    expect(hint).toContain("e1.v1 与 e1.v2 为 lt");
    if (!complete) expect(hint).toContain("补齐 evidence_refs 中的e1.v2");
  });

  it.each(["magnitude", "rate", "change"] as const)("未绑定的 %s 运算不冲抵另一个原值高低缺口", async measure => {
    const test = harness();
    test.analysisReport.mockResolvedValue({
      kind: "business_report", status: "succeeded", report: {summary: answer}, public_answer: answer,
      invalid_interpretations: [1], interpretation_issues: {"1": "comparison"},
      comparison_feedback: {"1": {"1": []}}, missing_comparison_count: 1,
      comparison_repairs: [{input_refs: ["run-1.f1", "run-1.f2"], relation: "lt"}],
    });
    const result = await executeInquiryReport({
      body: "{{e1.v1}}、{{e1.v2}}。", interpretations: [{evidence_refs: ["e1.v1"],
        comparisons: [{input_refs: ["e1.v2", "e1.v1"], measure, relation: "lt"}]}],
    }, test.request);
    const hint = result.content[0]?.text;
    expect(hint).toMatch(/补齐 evidence_refs 中的e1\.v2/u);
    expect(hint).toContain("在 comparisons 补齐e1.v1 与 e1.v2 为 lt");
    expect(hint).not.toContain("原值关系为 gt");
  });

  it.each([false, true])("同号修正和必答孰高不能互相抵销，绑定完整=%s", async complete => {
    const test = harness();
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", partial_analysis: true,
      report: {summary: answer}, public_answer: answer, missing_comparison_count: 1,
      comparison_repairs: [{input_refs: ["run-1.f1", "run-1.f2"], relation: "lt"}],
      invalid_interpretations: [1], interpretation_issues: {"1": "comparison"},
      comparison_feedback: {"1": {"1": complete ? ["gt", "same"] : []}},
    });
    const result = await executeInquiryReport({
      body: "{{e1.v1}}、{{e1.v2}}。", interpretations: [{
        evidence_refs: complete ? ["e1.v1", "e1.v2"] : ["e1.v1"],
        comparisons: [{input_refs: ["e1.v2", "e1.v1"], measure: "change", relation: "opposite"}],
      }],
    }, test.request);
    const hint = result.content[0]?.text ?? "";
    expect(hint).toContain(complete ? "same" : "补齐 evidence_refs 中的e1.v2");
    expect(hint).toContain("在 comparisons 补齐e1.v1 与 e1.v2 为 lt");
    expect(hint).not.toMatch(/\bgt\b/u);
  });

  it("比较校正给出原顺序的核实结果，仅定位错误的操作，不回显草稿和内部编号", async () => {
    const test = harness();
    test.request.turnMessages = () => Promise.resolve([]);
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded",
      public_answer: answer, invalid_interpretations: [1], interpretation_issues: {"1": "comparison"},
      comparison_feedback: {"1": {"1": ["lt", "opposite"], "2": []}},
      report: {summary: answer, sections: [], body_evidence: []}});
    const result = await executeInquiryReport({
      body: "{{e1.v1}}、{{e1.v2}}。",
      interpretations: [{text: "内部草稿的比较。", evidence_refs: ["e1.v1", "e1.v2"], comparisons: [
        {input_refs: ["e1.v1", "e1.v2"], measure: "change", relation: "same"},
        {input_refs: ["e1.v1", "e1.v2"], measure: "rate", relation: "lt"},
      ]}],
    }, test.request);
    const hint = result.content[0]?.text ?? "";
    expect(hint).toContain("第1项");
    expect(hint).toContain("lt");
    expect(hint).toContain("opposite");
    expect(hint).toContain("direction");
    expect(hint).toContain("order");
    expect(hint).not.toContain("仅支持 lt");
    expect(hint).toMatch(/第2项[^。]*不可比/);
    expect(hint).not.toMatch(/内部草稿|run-/);
  });

  it("已带正式依据的解读出现手写数量时优先反馈该段的数值问题", async () => {
    const test = harness();
    test.request.turnMessages = () => Promise.resolve([]);
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", public_answer: answer,
      invalid_interpretations: [1], interpretation_issues: {"1": "number"},
      report: {summary: answer, sections: [], body_evidence: []}});
    const result = await executeInquiryReport({
      body: "甲行{{e1.v1}}。",
      interpretations: [{text: "分项上升，约占70%。", evidence_refs: ["e1.v1", "e1.v2"]}],
    }, test.request);
    const hint = result.content[0]?.text ?? "";
    expect(hint).toContain("纯文字");
    expect(hint).not.toMatch(/不在选用|70%|run-/);
  });

  it("正文与解读共用依据不构成确定差错，不占用局部修正机会", async () => {
    const test = harness();
    test.request.turnMessages = () => Promise.resolve([]);
    const body = "甲行{{e1.v1}}，另一项{{e1.v2}}。";
    const first = await executeInquiryReport({
      body, interpretations: [{text: "另一项为{{e1.v2}}，甲行有{{e1.v1}}。", evidence_refs: ["e1.v1", "e1.v2"]}],
    }, test.request);
    expect(first.details).toMatchObject({kind: "business_report"});
    expect(test.analysisReport).toHaveBeenCalledTimes(1);
    const independent = await executeInquiryReport({
      body, interpretations: [{text: "建议复核两个期间的分类口径。", evidence_refs: ["e1.v1", "e1.v2"]}],
    }, test.request);
    expect(independent.details).toMatchObject({kind: "business_report"});
  });

  it("表格和正文引用同一组数值时保留独立建议，仅在后端指出差错时反馈", async () => {
    const test = harness();
    test.request.turnMessages = () => Promise.resolve([]);
    const table = "|项目|甲|乙|\n|---|---|---|\n|规模|{{e1.v1}}|{{e1.v2}}|";
    const input = {
      body: table + "\n\n甲为{{e1.v1}}，乙为{{e1.v2}}。建议核实两家业务范围。",
      interpretations: [{text: "两家的规模有差距。", evidence_refs: ["e1.v1", "e1.v2"]}],
    };
    const first = await executeInquiryReport(input, test.request);
    expect(first.details).toMatchObject({kind: "business_report"});
    expect(test.analysisReport.mock.lastCall?.[0].summary).toContain("建议核实两家业务范围");
    test.analysisReport.mockResolvedValueOnce({kind: "business_report", status: "succeeded",
      public_answer: answer, unbound_paragraphs: [2], partial_analysis: true,
      report: {summary: answer, sections: [], body_evidence: []}});
    const correction = await executeInquiryReport(input, test.request);
    expect(correction.details).toMatchObject({error_code: "ANALYSIS_REPORT_FORMAT"});
    expect(correction.content[0]?.text).toContain("正文第2段");
    expect(correction.content[0]?.text).not.toMatch(/重复引用|analysis_calculate/);
    expect(test.analysisExecute).not.toHaveBeenCalled();
    const clean = await executeInquiryReport({...input, body: table}, test.request);
    expect(clean.details).toMatchObject({kind: "business_report"});
  });

  it("解读的金额引用和事实表共用同一格式及短引用解析", async () => {
    const test = harness();
    const quantity = "{{e1.v1|format=money|unit=亿元}}";
    await executeInquiryReport({
      body: "余额" + quantity + "。",
      interpretations: [{text: "余额已达" + quantity + "。", evidence_refs: ["e1.v1"]}],
    }, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      summary: "余额{{run-1.f1}}。",
      interpretations: [{text: "余额已达{{run-1.f1}}。", evidence_refs: ["run-1.f1"]}],
    });
  });

  it("只有后端明确标记遗漏解读的诊断才要求补写，与其他校正共享一次机会", async () => {
    const test = harness();
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", public_answer: answer,
      missing_interpretation: true, report: {summary: answer, sections: [], body_evidence: []}});
    const ordinary = await executeInquiryReport({body: diagnosis}, test.request);
    expect(ordinary.details).toMatchObject({kind: "business_report"});
    const first = await executeInquiryReport({diagnosis}, test.request);
    expect(first.details).toMatchObject({status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_FORMAT"});
    expect(first.content[0]?.text).toMatch(/补写 interpretations/);
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    const second = await executeInquiryReport({diagnosis}, test.request);
    expect(second.details).toMatchObject({kind: "business_report", public_answer: answer});
    expect(test.analysisReport).toHaveBeenCalledTimes(3);
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("未满足查询前置条件不消耗解读校正机会，正式纠错最多一次", async () => {
    const test = harness();
    const prior = {...failedAnswer, details: {
      kind: "analysis_answer", validation_stage: "prerequisite", status: "ARGUMENT_ERROR",
    }};
    const verified = {kind: "business_report", status: "succeeded", public_answer: answer,
      invalid_interpretations: [1], interpretation_issues: {"1": "comparison"},
      report: {summary: answer, sections: [], body_evidence: []}};
    test.analysisReport.mockResolvedValue(verified);
    test.request.turnMessages = () => Promise.resolve([prior]);
    const input = {body: diagnosis, interpretations: [interpretation]};
    const first = await executeInquiryReport(input, test.request);
    expect(first.details).toMatchObject({status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_FORMAT"});
    expect(first.content[0]?.text).toContain("comparison_groups");
    test.request.turnMessages = () => Promise.resolve([prior, failedAnswer]);
    const result = await executeInquiryReport(input, test.request);
    expect(result.details).toMatchObject({kind: "business_report", public_answer: answer});
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it.each([false, true])("未核实的独立解读不消耗纠错机会，另有确定数量错误=%s", async (invalid) => {
    const test = harness();
    const input = {body: diagnosis, interpretations: [
      {...interpretation, purpose: "follow_up" as const},
      ...(invalid ? [{...interpretation, text: "另有二十笔。"}] : []),
    ]};
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", public_answer: answer,
      partial_analysis: true, invalid_interpretations: invalid ? [1, 2] : [1],
      interpretation_issues: invalid ? {"1": "unverified", "2": "number"} : {"1": "unverified"},
      report: {summary: answer, sections: [], body_evidence: []}});
    const first = await executeInquiryReport(input, test.request);
    if (invalid) {
      expect(first.content[0]?.text).toContain("仅修正 interpretations 第2段");
      expect(first.content[0]?.text).not.toMatch(/正文第|第1段/u);
    } else {
      expect(first.details).toMatchObject({kind: "business_report", partial_analysis: true});
    }
    expect(test.analysisReport).toHaveBeenCalledTimes(1);
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("核查附言出错只反馈对应说明，保留调查对象，不重取数", async () => {
    const test = harness();
    const note = {purpose: "follow_up" as const, evidence_refs: ["e1.v1"], followup_codes: ["a"]};
    const input = {body: diagnosis, interpretations: [
      {...note, text: "按客户类型检查结构。"}, {...note, text: "核查新增30万元的原因。"},
    ]};
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", public_answer: answer,
      partial_analysis: true, invalid_interpretations: [1, 2],
      interpretation_issues: {"1": "unverified", "2": "attachment"},
      report: {summary: answer, sections: [], body_evidence: []}});
    const first = await executeInquiryReport(input, test.request);
    expect(first.content[0]?.text).toContain("仅修正 interpretations 第2段");
    expect(first.content[0]?.text).toContain("保留独立核查项");
    expect(first.content[0]?.text).not.toMatch(/正文第|第1段|30万元/u);
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    const recovered = await executeInquiryReport(input, test.request);
    expect(recovered.details).toMatchObject({kind: "business_report", partial_analysis: true});
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("同段核查对象部分失效只纠正相关项，保留首段和其余项，不扩大纠错预算", async () => {
    const test = harness();
    const note = {purpose: "follow_up" as const, evidence_refs: ["e1.v1"], followup_codes: ["a", "b", "c"]};
    const input = {body: diagnosis, interpretations: [interpretation, note]};
    test.analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", public_answer: answer,
      partial_analysis: true, invalid_interpretations: [2], interpretation_issues: {"2": "followup"},
      followup_feedback: {"2": [2, 3, 99, "invalid"]}, report: {summary: answer, sections: [], body_evidence: []}});
    const first = await executeInquiryReport(input, test.request);
    expect(first.content[0]?.text).toContain("仅修正 interpretations 第2段");
    expect(first.content[0]?.text).toContain("followup_codes 第2、3项");
    expect(first.content[0]?.text).not.toMatch(/正文第|99|invalid/u);
    test.request.turnMessages = () => Promise.resolve([failedAnswer]);
    const second = await executeInquiryReport(input, test.request);
    expect(second.details).toMatchObject({kind: "business_report", partial_analysis: true, public_answer: answer});
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("保留有效结论模式只送回原解读重验，不自动排除独立建议", async () => {
    const test = harness();
    await executeInquiryReport({body: diagnosis, interpretations: [interpretation]},
      test.request, undefined, true, undefined, true);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      preserve_valid_conclusions: true,
      interpretations: [{...interpretation, evidence_refs: ["run-1.f1"]}],
    });
  });

  it("正式诊断明确交付空解读，普通回答允许解读，失败恢复不附带解读", async () => {
    const test = harness();
    const interpretations = [interpretation];
    await executeInquiryReport({body: diagnosis, interpretations}, test.request);
    await executeInquiryReport({diagnosis, interpretations: []}, test.request);
    await executeInquiryReport({diagnosis, interpretations}, test.request, undefined, true);
    expect(test.analysisReport).toHaveBeenCalledTimes(3);
    const calls = test.analysisReport.mock.calls;
    expect(calls[0]?.[0]).toMatchObject({interpretations: [{...interpretation, evidence_refs: ["run-1.f1"]}]});
    expect(calls[1]?.[0]).toMatchObject({interpretations: []});
    expect(calls[2]?.[0]).not.toHaveProperty("interpretations");
  });

  it("归因与普通预览遇到全文依赖时都等待正式回答", async () => {
    const test = harness();
    test.analysisReport.mockResolvedValue({
      kind: "analysis_report_preview", status: "succeeded", preview_text: answer, requires_full_summary: true,
    });
    const preview = createInquiryReportPreview();
    expect(await preview(diagnosis, test.request, undefined, false, "diagnosis")).toBeNull();
    expect(await preview(diagnosis, test.request, undefined, false, "body")).toBeNull();
    for (const [payload] of test.analysisReport.mock.calls) expect(payload).not.toHaveProperty("interpretations");
  });

  const lineage = {type: "lineage" as const, evidence_refs: ["e1.v1"]};
  const bar = {type: "bar" as const, evidence_refs: ["e1.v1", "e1.v2"]};

  it.each(["model_timeout", "model_failure", "tool_budget", "history", "other_scope", "unanchored"])(
    "模型异常时部分交付仅保留同轮同范围已签发的归因主项 %s", async mode => {
      const receipt = queryReceipt(["A"]);
      const {evidence, message} = receipt;
      const day = evidence.analysis_date;
      evidence.evidence_items = evidence.evidence_items.filter(atom => atom.org_code === "A");
      const anchor = {metric_code: "P", org_code: "A", date: day};
      const current = {...target, organizations: {codes: ["A"], names: ["甲行"]}};
      message.details = {...evidence, inquiry_target_snapshot: current, inquiry_attribution_request: "说明变动",
        inquiry_attribution_anchors: mode === "unanchored" ? [] : [anchor]};
      const second = queryReceipt(["A"], day, mode === "history" ? "prior" : "op-1");
      second.evidence.run_ref = "detail-run";
      second.evidence.evidence_items = second.evidence.evidence_items.filter(atom => atom.org_code === "A")
        .map(atom => ({...atom, ref: "detail-run.f1", metric_code: "sub", date: mode === "other_scope" ? "2026-07-31" : day}));
      second.message.details = {...second.evidence, inquiry_target_snapshot: current};
      const test = withQueries([receipt, second]);
      const original = test.request.answerEvidence;
      if (mode === "model_timeout" && original) {
        test.request.answerEvidence = async () => [...await original(), {
          ref: "e3", evidence: {kind: "metric_calculate", status: "failed", error_code: "CALCULATION_FAILED"},
        }];
      }
      test.request.executionFlow = "inquiry_v1";
      const reason = mode === "model_timeout" || mode === "tool_budget" ? mode : "model_failure";
      const result: unknown = await runTool(createPartialAnalysisTool(), {reason}, test.request);
      expect(result).toMatchObject({details: {partial_analysis: true, fallback_reason: reason}});
      expect(test.analysisReport.mock.lastCall?.[0]).toEqual({
        run_refs: mode === "history" ? [evidence.run_ref] : [evidence.run_ref, "detail-run"],
        summary: "", sections: [], fallback: true, concise_incomplete: true,
        required_observations: [{metric_code: "P", org_codes: ["A"], dates: [day]}],
        ...(reason === "model_timeout" ? {fallback_summary: true} : {}),
        ...(["model_timeout", "model_failure"].includes(mode) ? {attribution_refs: [evidence.run_ref + ".f1"]} : {}),
      });
    },
  );

  it("移除无依据的观察后，局部修正仍指向作者的原段号", async () => {
    const test = harness();
    test.analysisReport.mockResolvedValue({kind:"business_report", status:"succeeded", public_answer:answer,
      report:{summary:answer}, invalid_interpretations:[1], interpretation_issues:{"1":"number"}});
    const result = await executeInquiryReport({body:diagnosis,interpretations:[
      {text:"无依据"}, {text:"还有三十笔",evidence_refs:["e1.v1"]},
    ]},test.request);
    expect(result.content[0]?.text).toContain("仅修正 interpretations 第2段");
    expect(result.content[0]?.text).not.toContain("第1段");
  });

  it("无依据的观察不阻断独立事实和带来源的查法", async () => {
    const test = withQueries([queryReceipt(["A","B"])]);
    const investigation = {question:"是否集中到期？",approach:"按到期日分组核对。",condition:"到期跨月续作。",rationale:"建议先区分到期错位与客户转出。"};
    await executeInquiryReport({body:"{{e1.v1}}",interpretations:[
      {text:"确定是续存减少。"},
      {purpose:"follow_up",evidence_refs:["e1.v1"],investigation},
    ]},test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({
      summary:"{{run-A-B-2026-08-27.f1}}",interpretations:[{investigation,evidence_refs:["run-A-B-2026-08-27.f1"]}],
    });
  });

  it("归因预览与终稿共用当轮主项与比较操作数，未闭合的设想不进预览", async () => {
    const query = queryReceipt(["A","B"]);
    const primary = query.evidence.evidence_items[0];
    if (!primary) throw new Error("缺少追因主项");
    query.evidence.evidence_items.push({...primary, ref:query.evidence.run_ref+".f4",
      metric_code:"R",metric_name:"营业收入较同期"},{...primary, ref:query.evidence.run_ref+".f5",
      metric_code:"T",metric_name:"营业支出较同期"});
    query.message.details = {...query.evidence, inquiry_target_snapshot:target, inquiry_attribution_request:"为什么",
      inquiry_attribution_goal:"cause", inquiry_attribution_anchors:[{metric_code:"P",org_code:"A",date:"2026-08-27"}]};
    const test = withQueries([query]);
    const preview = createInquiryReportPreview();
    const comparisons = [{input_refs:["e1.v4","e1.v5"],measure:"change" as const},
      {input_refs:["e1.v1","e1.v4"],measure:"change" as const}];
    test.analysisReport.mockResolvedValueOnce({kind:"analysis_report_preview",status:"succeeded",preview_text:"已核实的差异。"});
    expect(await preview("",test.request,undefined,false,{comparisons})).toEqual("已核实的差异。");
    await executeInquiryReport({charts:[],interpretations:[{comparisons}]},test.request);
    const first = test.analysisReport.mock.calls[0]?.[0];
    const final = test.analysisReport.mock.calls[1]?.[0];
    expect(first).toMatchObject({preview:true,attribution_goal:"cause",attribution_refs:["run-A-B-2026-08-27.f1"]});
    expect(first?.interpretations).toHaveLength(1);
    expect(first?.interpretations).toEqual(final?.interpretations);
    expect(first?.summary).toBe(["f4","f5","f1"].map(key=>"{{"+query.evidence.run_ref+"."+key+"}}").join(" "));
    expect(first?.summary).toEqual(final?.summary);
    expect(first?.run_refs).toEqual(final?.run_refs);
    expect(first?.required_observations).toEqual(final?.required_observations);
    expect(await preview("",test.request,undefined,false,{comparisons:[{measure:"change",text:"夹带原稿"}]})).toBeNull();
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
  });

  it.each(["selected", "extra", "repeated", "other", "date", "anchor", "period", "rate", "base"] as const)(
    "从单项取值追因时只交付同机构同日的有效对照，不把原值当成已证实的变动 %s",
    async variant => {
      const query = queryReceipt(["A"]);
      const primary = query.evidence.evidence_items[0];
      if (!primary) throw new Error("缺少主指标");
      const rate = variant === "rate";
      primary.metric_name = rate ? "净利润同比增幅" : "净利润";
      query.evidence.metric_descriptors = [
        {binding_ref: "m1", code: "P", name: primary.metric_name, value_basis: rate ? "较同期增幅" : "本期", unit: rate ? "%" : "元",
          ...(rate ? {base_metric_code: "profit", comparison_period: "yoy", value_encoding: "percent"} : {})},
        {binding_ref: "m2", code: "R", name: "收入较上月", value_basis: "较上月", unit: "元", base_metric_code: "income"},
        {binding_ref: "m3", code: "S", name: "支出较上月", value_basis: "较上月", unit: "元", base_metric_code: "cost"},
      ];
      const first = {...primary, ref: query.evidence.run_ref + ".r", metric_code: "R", metric_name: "收入较上月"};
      const second = {...primary, ref: query.evidence.run_ref + ".s", metric_code: "S", metric_name: "支出较上月",
        ...(variant === "base" ? {role: "base"} : {}), value: "-2.00", display: "-2.00元",
        org_name: variant === "other" ? "乙行" : "甲行",
        org_code: variant === "other" ? "B" : "A", date: variant === "date" ? "2026-07-31" : primary.date};
      if (rate) Object.assign(primary, {unit: "%", display: "-5.00%"});
      query.evidence.evidence_items = [primary, first, second];
      query.message.details = {...query.evidence, inquiry_attribution_request: "想知道原因", inquiry_attribution_goal: "cause",
        ...(variant === "anchor" ? {inquiry_attribution_anchors: [{metric_code: "X", org_code: "A", date: primary.date}]} : {}),
        inquiry_target_snapshot: {...target, organizations: {codes: ["A"], names: ["甲行"]},
          required_metrics: [{metric_code: "P", ...(variant === "period" ? {comparisons: ["yoy"]} : {})}]}};
      const test = withQueries([query]);
      const result = await executeInquiryReport({
        ...(variant === "extra" ? {diagnosis: "已确认由某项业务导致。"} : {}),
        ...(variant === "repeated" ? {diagnosis: "{{e1.v2}} {{e1.v3}}"} : {}),
        charts: [], interpretations: [{comparisons: [{input_refs: ["e1.v2", "e1.v3"], measure: "magnitude"}]}],
      }, test.request);
      if (variant === "selected" || variant === "extra" || variant === "repeated") {
        const payload = test.analysisReport.mock.calls[0]?.[0];
        expect(payload).toMatchObject({
          attribution_goal: "cause",
          interpretations: [{comparisons: [{input_refs: [first.ref, second.ref]}]}],
        });
        expect(payload).not.toHaveProperty("attribution_refs");
        expect(payload?.summary).toContain("{{" + primary.ref + "}}");
        expect(payload?.summary).toContain("{{" + first.ref + "}}");
        expect(payload?.summary).toContain("{{" + second.ref + "}}");
        expect(payload?.summary).not.toContain("已确认");
      } else {
        expect(result.details).not.toMatchObject({kind: "business_report"});
        expect(test.analysisReport).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["published", "difference", "wrongPeriod", "anchored"] as const)("同比追因保留主项，不能用环比分项代替 %s", async mode => {
    const query = queryReceipt(["A"]);
    const [primary] = query.evidence.evidence_items;
    if (!primary) throw new Error("缺少正式变动");
    const codes = ["P", "R", "S", "M"];
    const wrongPeriod = mode === "wrongPeriod" || mode === "anchored";
    const basis = wrongPeriod ? "较上月" : "较同期";
    const names = ["利润较同期", "收入" + basis, "支出" + basis, "利润较上月"];
    query.evidence.metric_descriptors = codes.map((code, i) => ({
      binding_ref: "m" + i, code, name: names[i] ?? code, unit: "元", value_basis: code === "M" ? "较上月" : code === "P" ? "较同期" : basis,
      base_metric_code: code === "P" || code === "M" ? "profit" : "base" + code,
    }));
    query.evidence.evidence_items = query.evidence.metric_descriptors.map(metric => ({
      ...primary, ref: query.evidence.run_ref + "." + metric.code, metric_code: metric.code, metric_name: metric.name,
    }));
    const goal = mode === "published" ? {metric_code: "P"} : {metric_code: "profit", comparisons: ["yoy"], comparison_role: "difference"};
    query.message.details = {...query.evidence, inquiry_attribution_request: "想知道同比变化原因", inquiry_attribution_goal: "cause",
      ...(mode === "anchored" ? {inquiry_attribution_anchors: [{metric_code: "P", org_code: "A", date: primary.date}]} : {}),
      inquiry_target_snapshot: {...target, organizations: {codes: ["A"], names: ["甲行"]}, required_metrics: [goal]}};
    const test = withQueries([query]);
    const result = await executeInquiryReport({charts: [], interpretations: [
      {comparisons: [{input_refs: ["e1.v2", "e1.v3"], measure: "magnitude"}]},
    ]}, test.request);
    if (wrongPeriod) {
      expect(result.details).not.toMatchObject({kind: "business_report"});
      expect(test.analysisReport).not.toHaveBeenCalled();
      return;
    }
    const payload = test.analysisReport.mock.calls[0]?.[0];
    expect(payload?.attribution_refs).toEqual([query.evidence.run_ref + ".P"]);
    expect(payload?.summary).toContain("{{" + query.evidence.run_ref + ".P}}");
    expect(payload?.summary).not.toContain(query.evidence.run_ref + ".M");
  });

  it("归因正文漏标时仅恢复作者明确比较的本轮操作数，不接受其因果原文或另一机构", async () => {
    const query = queryReceipt(["A","B"]);
    query.message.details = {...query.evidence, inquiry_target_snapshot:target, inquiry_attribution_request:"为什么",
      inquiry_attribution_anchors:[{metric_code:"P",org_code:"A",date:"2026-08-27"}]};
    const test = withQueries([query]);
    const result = await executeInquiryReport({body:"一定由流失导致。", charts:[], interpretations:[
      {comparisons:[{input_refs:["e1.v1"],measure:"change",relation:"lt"}]},
    ]},test.request);
    expect(result.details).toMatchObject({kind:"business_report"});
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({summary:"{{run-A-B-2026-08-27.f1}}"});
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it.each(["cite","direction","comparison","operands"])("单独追问正式增幅时能恢复本轮数值但不作为贡献差额 %s", async mode => {
    const query = queryReceipt(["A","B"]);
    const metric = query.evidence.metric_descriptors[0];
    if (!metric) throw Error("缺少测试指标");
    Object.assign(metric,{value_basis:"较同期增幅",base_metric_code:"base",comparison_period:"yoy",
      value_encoding:"percent",unit:"%"});
    query.message.details = {...query.evidence, inquiry_target_snapshot:target,inquiry_attribution_request:"为何下降",
      inquiry_attribution_anchors:[{metric_code:"P",org_code:"A",date:"2026-08-27"}]};
    const test = withQueries([query]);
    await executeInquiryReport({...(mode === "operands" ? {} : {diagnosis:mode === "comparison" ? "调查。" : "{{e1.v1|" + mode + "}}"}),charts:[],
      interpretations:[{comparisons:[{input_refs:["e1.v1"],measure:"rate",relation:"lt"}]}]},test.request);
    const payload = test.analysisReport.mock.lastCall?.[0];
    expect(payload?.summary).toContain("{{run-A-B-2026-08-27.f1}}");
    expect(payload?.attribution_refs ?? []).toEqual([]);
    expect(payload?.lineage_ref).toBeUndefined();
  });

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
      expect(result.details).toMatchObject({report: {charts: [], presentation: {default_result_view: "table"}}});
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
    const previous = {diagnosis, ...(duplicate ? {body: "甲行{{e1.v1}}。"} : {}), charts: [], lineage_ref: "e1.v1"};
    const tool = createInquiryReportTool();
    const result = await runTool(tool, tool.prepareArguments?.(previous), test.request);
    const payload = test.analysisReport.mock.calls[0]?.[0];
    expect(payload).toMatchObject({presentation: {profile: "diagnostic"},
      summary: "甲行净利润较同期{{run-A-B-2026-08-27.f1|change}}。"});
    expect(payload).not.toHaveProperty("lineage_ref");
    expect(result.details.report.charts).toEqual([]);
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it("模型在解读数组中提交完整待查问题时保留自己的来源，不丢掉独立正文", () => {
    const tool=createInquiryReportTool();
    const input={body:"{{e1.v1}}",interpretations:[{evidence_refs:["e1.v1"],question:"是否存在跨期影响？",
      approach:"按业务发生日核对。",condition:"部分业务在跨期后入账",rationale:"这会影响对持续性的判断。"}]};
    const original=structuredClone(input);
    const normalized=tool.prepareArguments?.(input);
    expect(normalized).toMatchObject({body:input.body,interpretations:[{evidence_refs:["e1.v1"],
      investigation:{question:"是否存在跨期影响？",approach:"按业务发生日核对。"}}]});
    expect(input).toEqual(original);
    for (const bad of [{extra:true},{investigation:{question:"不同的问题"}},{text:"不能由问题代为陈述"}]) {
      const conflict={...input,interpretations:[{...input.interpretations[0],...bad}]};
      expect(tool.prepareArguments?.(conflict)).toEqual(conflict);
    }
  });

  it("列表里的调查与比较分别有独立依据时整组归位，完全重复的比较只核验一次", () => {
    const tool=createInquiryReportTool();
    const pair={input_refs:["e1.v1","e1.v2"],measure:"magnitude",relation:"lt"};
    const extra={input_refs:["e1.v4","e1.v3"],measure:"value"};
    const plan={evidence_refs:["e1.v2"],question:"是否受季节性影响？",approach:"对照历年同期。"};
    const input={comparisons:[pair,extra],interpretations:[{comparisons:[pair],investigation:[plan]}]};
    const result=tool.prepareArguments?.(input);
    expect(result).toMatchObject({interpretations:[{comparisons:[pair,extra]},
      {evidence_refs:["e1.v2"],investigation:{question:plan.question,approach:plan.approach}}]});
    expect(result).not.toHaveProperty("comparisons");
    for(const malformed of [
      {comparisons:[{...pair,relation:"gt"}],investigation:[plan]},
      {comparisons:[pair],evidence_refs:["e1.v3"],investigation:[plan]},
      {comparisons:[pair],investigation:[{...plan,evidence_refs:undefined}]},
    ]) {
      const conflict={...input,interpretations:[malformed]};
      expect(tool.prepareArguments?.(conflict)).toEqual(conflict);
    }
  });

  it("独立比较归位后仍经原工具验证，不改变核查计划、比较操作数和段号", async () => {
    const test = withQueries([queryReceipt(["A","B"])]);
    const tool = createInquiryReportTool();
    const comparisons = [{input_refs:["e1.v1", "e1.v2"], measure:"magnitude", relation:"gt"}];
    const plan = {purpose:"follow_up", evidence_refs:["e1.v1"],
      investigation:{question:"是否集中到期？", approach:"按到期日分组核对。"}};
    const body = "{{e1.v1}} {{e1.v2}}";
    const original = {body, interpretations:[plan], comparisons};
    const normalized = tool.prepareArguments?.(original);
    expect(normalized).toEqual({body, interpretations:[plan,{comparisons}]});
    expect(original.interpretations).toHaveLength(1);
    await runTool(tool, normalized, test.request);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({interpretations:[
      {purpose:"follow_up", investigation:plan.investigation},
      {comparisons:[{measure:"magnitude", relation:"gt", input_refs:["run-A-B-2026-08-27.f1", "run-A-B-2026-08-27.f2"]}]},
    ]});
    for (const conflict of [{interpretations:[{comparisons}]}, {interpretations:null}, {comparisons:"gt"}]) {
      const input = {...original, ...conflict};
      expect(tool.prepareArguments?.(input)).toEqual(input);
    }
  });

  it.each([true,false])("调查说明和比较错放时各自保留来源，不能为独立目录项借用附言起点 %s", async array => {
    const test = withQueries([queryReceipt(["A","B"])]);
    const tool = createInquiryReportTool();
    const plan = {question:"是否集中到期？", approach:"分组查到期日。", decision:"先复核到期波动还是客户留存？"};
    const item = {purpose:"follow_up",evidence_refs:["e1.v2"],...plan};
    const observation = {comparisons:[{input_refs:["e1.v1","e1.v2"], measure:"value"}]};
    const input = {body:"{{e1.v1}} {{e1.v2}}", interpretations:[observation],
      investigation:array ? [item] : item, followup_codes:["unknown"]};
    const before = structuredClone(input);
    const clean = tool.prepareArguments?.(input);
    expect(clean).not.toHaveProperty("investigation");
    expect(clean).not.toHaveProperty("followup_codes");
    expect(input).toEqual(before);
    await runTool(tool, clean, test.request);
    const payload = test.analysisReport.mock.lastCall?.[0];
    expect(payload).toMatchObject({interpretations:[{comparisons:[{measure:"value"}]},
      {purpose:"follow_up",evidence_refs:["run-A-B-2026-08-27.f2"],investigation:plan}]});
    expect(JSON.stringify(payload)).not.toContain("unknown");
    for (const bad of [{unknown:"other"}, {investigation:{...item,comparisons:[]}}, {investigation:"文本"}]) {
      const malformed = {...input,...bad};
      const normalized = tool.prepareArguments?.(malformed);
      expect(normalized).toMatchObject(bad);
    }
  });

  it.each(["", " ", "核".repeat(161)])("可选核查说明保留独立比较及问题和查法 %#", decision => {
    const tool = createInquiryReportTool();
    const comparisons = [{input_refs:["e1.v1","e1.v2"], measure:"value"}];
    const plan = {question:"到期后是否续作？", approach:"按到期日核对。", decision};
    const evidence_refs = ["e1.v2"];
    const input = {comparisons, investigation:[{evidence_refs, ...plan}]};
    expect(tool.prepareArguments?.(input)).toEqual({
      interpretations:[{comparisons}, {purpose:"follow_up", evidence_refs, investigation:plan}],
    });
    for (const fields of [{decision:3},{extra:true}]) {
      const wrong = {comparisons, investigation:[{evidence_refs, ...plan, ...fields}]};
      expect(tool.prepareArguments?.(wrong)).toEqual(wrong);
    }
  });

  it("按分析选择对比、额外事实和下一步解释，旧调用正文和不合法的引用不被重写", () => {
    const tool = createInquiryReportTool();
    const comparisons = [{input_refs:["e1.v1","e1.v2"], measure:"value"}];
    const plan = {question:"是否集中到期？", approach:"按到期日核对。",
      condition:"变动可能只集中在个别到期日", rationale:"可用来区分短时波动与持续变化。"};
    const evidence_refs = ["e1.v1"];
    const input = {comparisons, diagnosis:["{{e1.v3|change}}","{{e2.v1}}"],
      investigation:[{evidence_refs, ...plan}]};
    const before = structuredClone(input);
    expect(tool.prepareArguments?.(input)).toEqual({diagnosis:"{{e1.v3|change}} {{e2.v1}}",
      interpretations:[{comparisons},{purpose:"follow_up",evidence_refs,investigation:plan}]});
    expect(input).toEqual(before);
    for (const diagnosis of ["原文", ["{{e1.v1}} 另一个金额"], ["错误来源"], ["{{e1.v3|cite}}"]]) {
      expect(tool.prepareArguments?.({diagnosis})).toEqual({diagnosis});
    }
  });

  it("单个调查起点按原引用核对，不从正文猜测，也不让多项调查互借来源", async () => {
    const tool = createInquiryReportTool();
    const test = withQueries([queryReceipt(["A","B"])]);
    const plan = {question:"亏损是否集中？", approach:"分业务核对。"};
    const item = {question:"成本是否变动？", approach:"按月份查明。"};
    const comparisons = [{input_refs:["e1.v1","e1.v2"], measure:"value"}];
    const input = {body:"{{e1.v1}} {{e1.v2}}", comparisons, investigation:[
      {evidence_refs:"e1.v1",...plan},{evidence_refs:["e1.v2"],...item},
    ]};
    const original = structuredClone(input);
    await runTool(tool, tool.prepareArguments?.(input), test.request);
    expect(input).toEqual(original);
    expect(test.analysisReport.mock.lastCall?.[0]).toMatchObject({interpretations:[
      {comparisons:[{measure:"value"}]},
      {evidence_refs:["run-A-B-2026-08-27.f1"], investigation:plan},
      {evidence_refs:["run-A-B-2026-08-27.f2"], investigation:item},
    ]});
    for (const evidence_refs of ["", 2, {ref:"e1.v1"}]) {
      const bad = {investigation:[{evidence_refs,...item}]};
      expect(tool.prepareArguments?.(bad)).toEqual(bad);
    }
  });

  it("仅兼容待执行的旧选图参数，当前 charts 优先于旧引用", () => {
    const tool = createInquiryReportTool();
    expect(tool.parameters.properties).not.toHaveProperty("lineage_ref");
    expect(tool.prepareArguments?.({diagnosis, lineage_ref: "e1.v1"})).toEqual({diagnosis, charts: [lineage]});
    expect(tool.prepareArguments?.({diagnosis, chart: bar, lineage_ref: "e1.v1"})).toEqual({diagnosis, charts: [bar, lineage]});
    expect(tool.prepareArguments?.({diagnosis, chart: bar})).toEqual({diagnosis, chart: bar});
    expect(tool.prepareArguments?.({diagnosis, charts: [bar], lineage_ref: "e1.v1"})).toEqual({diagnosis, charts: [bar]});
  });

  it("双正文按本轮目标选定后，图仍须引用选中那份正文", async () => {
    const reason = "为什么下降？";
    const test = lineageInquiry("两家利润为什么下降？", reason);
    const body = "乙行{{e1.v2}}。";
    await executeInquiryReport({body, diagnosis, charts: [lineage]}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toHaveProperty("lineage_ref", "run-A-B-2026-08-27.f1");
    await executeInquiryReport({body, diagnosis, charts: [{...lineage, evidence_refs: ["e1.v2"]}]}, test.request);
    expect(test.analysisReport.mock.calls[1]?.[0]).not.toHaveProperty("lineage_ref");

    const ordinary = lineageInquiry("两家利润变动额是多少？");
    await executeInquiryReport({body, diagnosis, charts: [lineage]}, ordinary.request);
    expect(ordinary.analysisReport.mock.calls[0]?.[0]).toHaveProperty("summary", "乙行{{run-A-B-2026-08-27.f2}}。");
    expect(ordinary.analysisReport.mock.calls[0]?.[0]).not.toHaveProperty("lineage_ref");
  });

  it("额外无关的同日事实不能让报数稿覆盖已完整引用主项的分析", async () => {
    const query = queryReceipt(["A", "B"]);
    const [main] = query.evidence.evidence_items;
    if (!main) throw new Error("缺少测试事实");
    const extra = {...main, ref: query.evidence.run_ref + ".extra", metric_code: "EXTRA"};
    query.evidence.evidence_items = [main, extra];
    query.message.details = {...query.evidence, inquiry_target_snapshot: target,
      inquiry_attribution_request: "说明变动", inquiry_attribution_anchors: [main]};
    const test = withQueries([query]);
    await executeInquiryReport({diagnosis, body: "金额{{e1.v1}}，存款{{e1.v2}}。"}, test.request);
    expect(test.analysisReport.mock.lastCall?.[0].summary).toContain("净利润较同期");
  });

  it("原问题中的否定引用不应删改业务正文", async () => {
    const test = lineageInquiry("请不要复述“不能判断”，先给出两家变动。");
    await executeInquiryReport({body: "甲行{{e1.v1}}。现有信息不能判断主因。"}, test.request);
    expect(test.analysisReport.mock.lastCall?.[0].summary).toContain("不能判断主因");
  });

  it("双正文按已签发的主项覆盖选择，保留另一基期和增幅，不拼接两份文案", async () => {
    const query = queryReceipt(["A", "B"]);
    const [main] = query.evidence.evidence_items;
    if (!main) throw new Error("缺少测试事实");
    const month = {...main, ref: query.evidence.run_ref + ".mom", metric_code: "M"};
    const rate = {...main, ref: query.evidence.run_ref + ".rate", metric_code: "R", unit: "%"};
    query.evidence.evidence_items = [main, month, rate, ...query.evidence.evidence_items.slice(1)];
    query.message.details = {...query.evidence, inquiry_target_snapshot: target,
      inquiry_attribution_request: "比较两个基期并说明变化",
      inquiry_attribution_anchors: [main, month]};
    const test = withQueries([query]);
    const body = "较上月{{e1.v2|change}}，变动率{{e1.v3}}。较同期{{e1.v1|change}}。";
    const input = {body, diagnosis, charts: []};
    test.analysisReport.mockResolvedValueOnce({
      kind: "analysis_report_preview", status: "succeeded", preview_text: answer,
    });
    await createInquiryReportPreview()(body, test.request, undefined, false);
    await executeInquiryReport(input, test.request);
    const [preview, final] = test.analysisReport.mock.calls;
    expect(final?.[0]).toMatchObject({
      summary: preview?.[0].summary, attribution_refs: [main.ref, month.ref],
      presentation: {profile: "diagnostic"},
    });
    expect(final?.[0].summary).toContain(rate.ref);
    expect(final?.[0].summary).not.toContain("甲行");
    for (const extra of ["{{e1.v4}}", "{{e1.v99}}", "{{e1.v"]) {
      await executeInquiryReport({...input, body: body + extra}, test.request);
      expect(test.analysisReport.mock.lastCall?.[0].summary).toBe("甲行净利润较同期{{" + main.ref + "|change}}。");
    }
    expect(test.analysisExecute).not.toHaveBeenCalled();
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

  it("整组已核实没有共同日，草稿误引各自日期时只提交主组缺口", async () => {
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
    expect((await answerWith(wrong)).terminate).toBe(true);
    expect(test.analysisReport.mock.calls.at(-1)?.[0]).toMatchObject({run_refs: ["joint"], summary: "{{joint.g1}}", focus_refs: []});
    expect(test.analysisReport.mock.calls.at(-1)?.[0]).not.toHaveProperty("fallback");
    local.splice(0, 1, extra("first", "exact"), extra("second", "exact"));
    expect((await answerWith("第一日{{e2.v1}}，第二日{{e3.v1}}。")).terminate).toBe(true);
    expect(test.analysisReport.mock.calls.at(-1)?.[0].summary).toBe("{{joint.g1}}");

    const rejected = async (body = wrong, error_code = "ANALYSIS_REPORT_REFERENCE") => {
      test.analysisReport.mockClear();
      expect((await answerWith(body)).details).toMatchObject({error_code});
      expect(test.analysisReport).not.toHaveBeenCalled();
    };
    await rejected("一项{{e2.v1}}，另一项{{e7.v9}}。");
    main.inquiry_issues.push("查询尚未完成");
    await rejected(wrong, "INQUIRY_TARGET_INCOMPLETE");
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
    expect(test.analysisReport.mock.calls[0]?.[0].planning_gaps).toEqual(
      expect.arrayContaining([expect.stringContaining("乙行")]),
    );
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

  it("分组图被拒绝后保留正文，不自动改画或重读历史", async () => {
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
    expect(result.details).toHaveProperty("report.summary", expect.stringContaining("已核验正文"));
    expect(result.details).not.toHaveProperty("report.charts.0");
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
    expect(createInquiryReportTool().parameters.properties).not.toHaveProperty("preview");
  });

  it.each([true, false])("对账三项均在本轮正文中才带回已签发的差额，完整=%s", async complete => {
    const query = source();
    query.evidence_items = ["f1", "f2", "f3"].map((id, index) => ({
      ...query.evidence_items[0]!, ref: "run-1." + id, metric_code: "M" + index,
    }));
    const test = harness([{ref: "e1", evidence: query}]);
    test.request.turnMessages = () => Promise.resolve([{
      role: "toolResult", toolName: "metric_query", toolCallId: "observe", timestamp: 0,
      isError: false, content: [], details: {...query, inquiry_attribution_request: "分项核对",
        inquiry_target_snapshot: {version: 1, ref: "target:op-1", operationId: "op-1",
          sourceQuestion: "分项核对", topic: "存款", organizations: {codes: ["A"], names: ["甲行"]},
          time: {date_selection: "exact", start: "2026-08-27", end: "2026-08-27"}}},
    }]);
    const fact = {task_id: "task", fact_id: "one"};
    test.request.answerEvidence = () => Promise.resolve([
      {ref: "e1", evidence: query},
      {ref: "e2", evidence: {
        kind: "metric_calculate", status: "succeeded", execution_turn_id: "op-1",
        calculation_ref: {task_id: "task", calculation_id: "calc"}, run_refs: ["run-1"],
        inputs: {current: fact, base: {...fact, fact_id: "two"}, check: {...fact, fact_id: "three"}},
        limitations: [], evidence_items: [{ref: "calculation.calc.reconcile", name: "reconcile",
          type: "calculation", value: "-0.001", display: "负值，绝对值小于0.01元", unit: "元",
          input_refs: query.evidence_items.map(item => item.ref)}],
      }},
    ]);
    const body = "总额{{e1.v1}}，分项{{e1.v2}}" + (complete ? "和{{e1.v3}}" : "") + "。";
    await executeInquiryReport({body}, test.request);
    const payload = test.analysisReport.mock.lastCall?.[0];
    if (complete) expect(payload).toHaveProperty("calculation_refs", [{task_id: "task", calculation_id: "calc"}]);
    else expect(payload).not.toHaveProperty("calculation_refs");
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])(
    "仅恢复由正文两项操作数支持的差额解读，完整=%s，历史=%s", async (complete, history) => {
    const test = harness();
    const fact = {task_id: "task", fact_id: "one"};
    test.request.answerEvidence = () => Promise.resolve([
      {ref: "e1", evidence: source("run-1", history ? "prior" : "op-1")},
      {ref: "e2", evidence: {
        kind: "metric_calculate", status: "succeeded", execution_turn_id: "op-1",
        calculation_ref: {task_id: "task", calculation_id: "calc"}, run_refs: ["run-1"],
        inputs: {current: fact, base: {...fact, fact_id: "two"}}, limitations: [],
        evidence_items: [{ref: "calculation.calc.difference", type: "calculation", name: "difference",
          value: "-1.75", unit: "元", display: "-1.75元", input_refs: ["run-1.f1", "run-1.f2"]}],
      }},
    ]);
    const draft = {body: "甲行{{e1.v1}}" + (complete ? "，乙行{{e1.v2}}" : "") + "。",
      interpretations: [{text: "差额为{{e2.v1}}。", evidence_refs: ["e2.v1"]}]};
    for (const recover of [false, true]) {
      await executeInquiryReport(draft, test.request, undefined, recover, undefined, recover);
      const payload = test.analysisReport.mock.lastCall?.[0];
      if (complete) {
        expect(payload).toHaveProperty("calculation_refs", [{task_id: "task", calculation_id: "calc"}]);
        if (recover) expect(payload?.focus_refs).toEqual(["run-1.f1", "run-1.f2"]);
        if (history) expect(payload?.context_run_refs).toEqual(["run-1"]);
      } else expect(payload).not.toHaveProperty("calculation_refs");
    }
  });

  it.each([true, false])("调查附言不能选入未使用的计算回执，历史=%s", async history => {
    const test = harness();
    const fact = {task_id: "task", fact_id: "one"};
    test.request.answerEvidence = () => Promise.resolve([
      {ref: "e1", evidence: source("run-1", history ? "prior" : "op-1")},
      {ref: "e2", evidence: {
        kind: "metric_calculate", status: "succeeded", execution_turn_id: "op-1",
        calculation_ref: {task_id: "task", calculation_id: "calc"}, run_refs: ["run-1"],
        inputs: {current: fact, base: {...fact, fact_id: "two"}}, limitations: [],
        evidence_items: [{ref: "calculation.calc.difference", type: "calculation", name: "difference",
          value: "-1.75", unit: "元", display: "-1.75元", input_refs: ["run-1.f1", "run-1.f2"]}],
      }},
    ]);
    catalogBindingView(test.request, [
      {code: "term", name: "期限", binding_ref: "term-binding"},
      {code: "date", name: "日期", binding_ref: "date-binding"},
    ]);
    const body = "甲行{{e1.v1}}，乙行{{e1.v2}}。";
    for (const recover of [false, true]) {
      for (const plan of [{investigation: {inspect: ["k1"], group_by: ["k2"]}}, {followup_codes: ["term"]}]) {
        const note = {...plan, purpose: "follow_up" as const, evidence_refs: ["e1.v1"],
          text: "进一步核实{{e2.v1}}的依据。"};
        await executeInquiryReport({body, interpretations: [note]}, test.request, undefined, recover, undefined, recover);
        const payload = test.analysisReport.mock.lastCall?.[0];
        expect(payload).not.toHaveProperty("calculation_refs");
        expect(payload?.interpretations).toMatchObject([{evidence_refs: ["run-1.f1"]}]);
        if (history) expect(payload?.context_run_refs).toEqual(["run-1"]);
        if (recover) expect(payload?.focus_refs).toEqual(["run-1.f1", "run-1.f2"]);
      }
    }
    expect(test.analysisExecute).not.toHaveBeenCalled();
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
        judgment_kind: "ranking", higher_count: 2, input_refs: evidence.evidence_items.map(atom => atom.ref)}],
    }}]);
    await runTool(createInquiryReportTool(), {body: "比这家机构高的有{{e1.j1|higher_count}}。"}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      summary: "比这家机构高的有{{run-1.j1|higher_count}}。",
    });
  });

  it("排名组均值和相对均值差额按同一个判断引用提交，不捏造参照机构", async () => {
    const test = harness();
    const evidence = source();
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: {
      ...evidence, evidence_items: [...evidence.evidence_items, {ref: "run-1.j1", type: "observation",
        judgment_kind: "ranking", mean: "20万元", difference_from_mean: "-1万元",
        input_refs: evidence.evidence_items.map(atom => atom.ref)}],
    }}]);
    const body = "样本均值为{{e1.j1|mean}}，本机构减均值为{{e1.j1|difference_from_mean}}。";
    await runTool(createInquiryReportTool(), {body}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({summary: body.replaceAll("e1.", "run-1.")});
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
    "%s 原样返回，只校验一次，不触发事实列表回退或补查",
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
        content: [{ text: message }],
        details: {
          kind: "analysis_answer",
          status: "ARGUMENT_ERROR",
          error_code: code,
          retryable: true,
        },
      });
      expect(result).not.toHaveProperty("terminate", true);
      expect(test.analysisReport).toHaveBeenCalledOnce();
      expect(test.analysisReport.mock.calls[0]![0]).not.toHaveProperty("fallback");
      expect(test.analysisExecute).not.toHaveBeenCalled();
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
    const noRecords = "所选期间未查到匹配记录。";
    test.analysisReport.mockResolvedValueOnce({
      kind: "business_report", status: "succeeded", public_answer: noRecords, partial_analysis: false,
      report: {summary: noRecords, body_evidence: []},
    });
    const result: unknown = await runTool(
      createInquiryAnswerTool(),
      { body: "未通过校验的草稿。" },
      test.request,
    );
    expect(result).toMatchObject({
      terminate: true, details: {public_answer: noRecords, partial_analysis: false, report: {summary: noRecords}},
    });
    expect(result).not.toHaveProperty("details.fallback_reason");
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    expect(test.analysisReport.mock.calls[1]![0]).toMatchObject({
      summary: "未通过校验的草稿。",
      preserve_valid_conclusions: true,
      focus_refs: [],
      sections: [],
      fallback: true,
      run_refs: ["run-1"],
    });
    expect(test.analysisExecute).not.toHaveBeenCalled();
  });

  it.each(["current", "mixed", "reuse"])(
    "%s选择性恢复仅交付后端核验的段落及缺口，保留原来源和追问范围",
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
      test.analysisReport.mockRejectedValueOnce(
        new BackendApiError(422, "草稿数字无依据", "ANALYSIS_REPORT_NUMBER"),
      );
      const verified = answer + "乙行净利润较同期减少3.25元。";
      const notice = "部分分析结论未通过事实核验，已省略。";
      const summary = verified + "\n\n" + notice;
      test.analysisReport.mockResolvedValueOnce({
        kind: "business_report", status: "succeeded", public_answer: summary,
        partial_analysis: true, gaps: [notice],
        report: {summary, sections: [], body_evidence: [
          {paragraph: 1, evidence_refs: ["run-1.f1", "run-1.f2"]},
          {paragraph: 2, evidence_refs: []},
        ]},
      });
      const result: unknown = await runTool(
        createInquiryAnswerTool(),
        { body: "甲行{{e1.v1}}，乙行{{e1.v2}}。\n\n未核验阈值999元。" },
        test.request,
      );
      expect(result).toMatchObject({
        terminate: true,
        details: {
          kind: "business_report",
          status: "succeeded",
          partial_analysis: true,
          fallback_reason: "corrections_exhausted",
        },
      });
      expect(test.analysisReport).toHaveBeenCalledTimes(2);
      expect(test.analysisReport.mock.calls[1]![0]).toEqual({
        explicit_comparison_values: true,
        run_refs: ["run-1"],
        context_run_refs: mode === "reuse" ? ["run-1"] : [],
        focus_refs: ["run-1.f1", "run-1.f2"],
        summary: "甲行{{run-1.f1}}，乙行{{run-1.f2}}。\n\n未核验阈值999元。",
        preserve_valid_conclusions: true,
        sections: [],
        fact_bindings: [],
        fallback: true,
      });
      expect(result).toHaveProperty("details.public_answer", summary);
      expect(result).toHaveProperty("details.report.summary", summary);
      expect(JSON.stringify(result)).not.toContain("999元");
      expect(result).toHaveProperty("details.report.charts[0].source_refs", [
        "run-1.f1",
        "run-1.f2",
      ]);
      expect(test.analysisExecute).not.toHaveBeenCalled();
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
      const result: unknown = await runTool(
        createInquiryAnswerTool(),
        {
          body: `甲行{{e1.v1}}。${selection === "body" ? "乙行{{e2.v2}}。" : ""}阈值999元。`,
          ...(selection === "chart" ? { chart } : {}),
        },
        test.request,
      );
      expect(test.analysisReport.mock.calls[0]?.[0]).toHaveProperty("focus_refs", []);
      expect(test.analysisReport.mock.calls[1]?.[0]).toMatchObject({
        fallback: true,
        run_refs: ["current", "history", "current-other"],
        context_run_refs: ["history"],
        focus_refs: ["history.f2", "current.f1"],
      });
      expect(result).toMatchObject({ terminate: true, details: { kind: "business_report" } });
      if (selection !== "body")
        expect(result).toHaveProperty("details.report.charts[0].source_refs", chart.evidence_refs);
      expect(test.analysisReport).toHaveBeenCalledTimes(2);
      expect(test.analysisExecute).not.toHaveBeenCalled();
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
    const result: unknown = await runTool(
      createInquiryAnswerTool(),
      {
        body: "甲行{{e1.v1}}、乙行{{e1.v2}}，阈值999元。",
        chart: { type: "bar", evidence_refs: ["e1.v1", "e1.v2"] },
      },
      test.request,
    );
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
    await expect(
      runTool(createInquiryAnswerTool(), { body: "甲行{{e1.v1}}，阈值999元。" }, test.request),
    ).rejects.toBe(forbidden);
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
    expect(result).toMatchObject({ terminate: true, details: { kind: "business_report" } });
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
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

  it.each(["已有结果可以参考。", "**关键数据**"])("只读历史正文%s缺少关注引用时仍拒绝正式交付", async (body) => {
    const test = harness([{ ref: "e1", evidence: source("run-1", "old-op") }]);
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body },
      test.request,
    );
    expect(result).toHaveProperty("details.error_code", "ANALYSIS_REPORT_REFERENCE");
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
  });

  it("拒绝图表的外部原子时保留已核验正文并说明缺口", async () => {
    const test = harness();
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "甲行{{e1.v1}}。", chart: { type: "bar", evidence_refs: ["e1.v1", "foreign.f1"] } },
      test.request,
    );
    expect(result).toHaveProperty("details.status", "succeeded");
    expect(result).toHaveProperty("details.report.charts", []);
    expect(result).toHaveProperty("details.report.presentation.default_result_view", "table");
    expect(result).toHaveProperty("details.partial_analysis", true);
    expect(result).toHaveProperty("details.public_answer", expect.stringContaining(answer));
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

  it.each(["", "{{e1.v1|cite}}"])("仅追加依赖已展示取值的口径说明时一并核验 %s", async cite => {
    const test = setup();
    test.analysisReport.mockResolvedValueOnce({
      kind: "analysis_report_preview", status: "succeeded", preview_text: "已核实取值。",
      body_evidence: [{paragraph: 1, evidence_refs: ["run-1.f1"]}],
    });
    const first = "甲行{{e1.v1}}。";
    await test.preview(first, test.request, undefined, false);
    await test.preview(first + "\n\n口径说明。" + cite, test.request, undefined, false);
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    expect(test.analysisReport.mock.calls[1]?.[0].summary).toBe(
      "甲行{{run-1.f1}}。\n\n口径说明。" + cite.replace("e1.v1", "run-1.f1"));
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

  it.each(["元", "万元", "亿元"])("指定%s时只传递目标展示单位，原值和舍入由金额服务核验", async unit => {
    const test = harness([{ref: "e1", evidence: source()}]);
    const body = `本期{{e1.v1|format=money|unit=${unit}}}。`;
    await executeInquiryReport({body}, test.request);
    test.analysisReport.mockResolvedValue({kind: "analysis_report_preview", status: "succeeded", preview_text: "已核验。"});
    await createInquiryReportPreview()(body, test.request, undefined, false);
    expect(test.analysisReport).toHaveBeenCalledTimes(2);
    for (const [payload] of test.analysisReport.mock.calls) {
      expect(payload).toMatchObject({summary: "本期{{run-1.f1}}。", value_formats: [{ref: "run-1.f1", kind: "money", unit}]});
    }
  });

  it("同一来源不能同时指定两个展示单位或与原值混用", async () => {
    const test = harness([{ref: "e1", evidence: source()}]);
    for (const other of ["format=money|unit=元", "format=raw"]) {
      const body = `本期{{e1.v1|format=money|unit=亿元}}，再列{{e1.v1|${other}}}。`;
      const result = await executeInquiryReport({body}, test.request);
      expect(result).toMatchObject({details: {status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_FORMAT"}});
      expect(result).toHaveProperty("content.0.text", expect.stringContaining("同一数值"));
    }
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  describe("同一金额展示冲突的末次恢复", () => {
    const body = "甲行{{e1.v1|format=money|unit=元}}，即{{e1.v1|format=money|unit=万元}}，再列{{e1.v1|format=money|unit=万元}}。";
    const prior: AgentMessage = {...failedAnswer, role: "toolResult", isError: true,
      details: {kind: "analysis_answer", status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_FORMAT"}};
    function single(operation = "op-1", unit = "元") {
      const receipt = source("run-1", operation);
      receipt.org_codes = ["A"];
      receipt.evidence_items = receipt.evidence_items.slice(0, 1);
      receipt.metric_descriptors[0]!.unit = unit;
      receipt.evidence_items[0]!.unit = unit;
      return receipt;
    }

    it("初次冲突允许纠正，耗尽后只按事实引用送后端重验，不保留草稿或猜测单位", async () => {
      const test = harness([{ref: "e1", evidence: single()}]);
      const tool = createInquiryAnswerTool();
      const input = {body, charts: []};
      expect(await runTool(tool, input, test.request)).toMatchObject({
        details: {status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_FORMAT"},
      });
      expect(test.analysisReport).not.toHaveBeenCalled();
      test.request.turnMessages = () => Promise.resolve([prior]);
      const recovered: unknown = await runTool(tool, input, test.request);
      expect(recovered).toMatchObject({
        terminate: true, details: {kind: "business_report", partial_analysis: true,
          fallback_reason: "corrections_exhausted"},
      });
      expect(recovered).toHaveProperty("details.public_answer", expect.stringContaining(answer));
      expect(test.analysisReport).toHaveBeenCalledOnce();
      const payload = test.analysisReport.mock.calls[0]![0];
      expect(payload).toMatchObject({fallback: true, concise_incomplete: true, run_refs: ["run-1"],
        focus_refs: ["run-1.f1"], summary: "", sections: [], fact_bindings: []});
      expect(payload).not.toHaveProperty("value_formats");
      expect(test.analysisExecute).not.toHaveBeenCalled();
    });

    it.each([
      ["混入原值", body + "{{e1.v1|format=raw}}", single()],
      ["不同机构", body + "{{e1.v2}}", source()],
      ["计数", body, single("op-1", "户")],
      ["历史来源", body, single("old-op")],
      ["无有效引用", body.replaceAll("e1.v1", "missing"), single()],
    ] as const)("%s 不得套用末次金额恢复", async (_, draft, receipt) => {
      const test = harness([{ref: "e1", evidence: receipt}]);
      test.request.turnMessages = () => Promise.resolve([prior]);
      expect(await runTool(createInquiryAnswerTool(), {body: draft}, test.request))
        .toMatchObject({details: {status: "ARGUMENT_ERROR"}});
      expect(test.analysisReport).not.toHaveBeenCalled();
    });

    it("仍有来源错误时停止恢复，重验拒绝时不交付本地金额", async () => {
      const test = harness([{ref: "e1", evidence: single()}]);
      test.request.turnMessages = () => Promise.resolve([{...prior, details: {kind: "analysis_answer",
        status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_SCOPE"}}]);
      const tool = createInquiryAnswerTool();
      expect(await runTool(tool, {body}, test.request)).toMatchObject({details: {status: "ARGUMENT_ERROR"}});
      expect(test.analysisReport).not.toHaveBeenCalled();
      test.request.turnMessages = () => Promise.resolve([prior]);
      const denied = new BackendApiError(403, "无权读取来源", "ANALYSIS_FORBIDDEN");
      test.analysisReport.mockRejectedValueOnce(denied);
      await expect(runTool(tool, {body}, test.request)).rejects.toBe(denied);
      expect(test.analysisReport).toHaveBeenCalledOnce();
    });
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

  it.each(["{{unknown}}", "{{e1.v2|wrong}}"])("局部恢复保留有效事实，坏引用 %s 不触发按原值展示", async bad => {
    const receipt = source();
    Object.assign(receipt.metric_descriptors[0]!, {
      value_basis: "较同期增幅", value_policy: "source_raw_v1", source_value_encoding: null,
    });
    const test = harness([{ref: "e1", evidence: receipt}]);
    const body = `需核验${bad}。\n\n指标为{{e1.v1}}。`;
    await executeInquiryReport({body}, test.request, undefined, true, undefined, true);
    const payload = test.analysisReport.mock.calls[0]![0];
    expect(payload).toMatchObject({summary: "指标为{{run-1.f1}}。", focus_refs: ["run-1.f1"]});
    expect(payload).not.toHaveProperty("value_refs");
    expect(payload).not.toHaveProperty("value_formats");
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


it("纠正次数用尽时只保留同一坏段仍有依据的事实，原文不为其他断言背书", async () => {
  const test = harness();
  const body = "甲行{{e1.v1}}。错误依据{{e9.v9}}。乙行{{e1.v2}}。";
  await executeInquiryReport({body}, test.request, undefined, true, undefined, true);
  expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
    summary: "{{run-1.f1}}\n\n{{run-1.f2}}",
    preserve_valid_conclusions: true,
    planning_gaps: [expect.stringContaining("依据无法核验")],
  });
});


it("有数机构数单独签发，预览、终稿和恢复都保留计数身份与原始范围", async () => {
  const evidence = {...source(), sample_counts:[{ref:"run-1.f1",metric_code:"P",date:"2026-08-27",
    value:3,unit:"家",input_refs:["run-1.f1","run-1.f2","run-1.f3"]}]};
  const {request, analysisReport, analysisExecute} = harness([{ref:"e1",evidence}]);
  const body = "甲行{{e1.v1|change}}。{{e1.v1|sample_count}}。";
  analysisReport.mockResolvedValueOnce({kind:"analysis_report_preview",status:"succeeded",preview_text:"取值"});
  await createInquiryReportPreview()(body, request);
  await executeInquiryReport({body,charts:[]}, request);
  await executeInquiryReport({body,charts:[]}, request, undefined, true, undefined, true);
  expect(analysisReport).toHaveBeenCalledTimes(3);
  for (const [payload] of analysisReport.mock.calls)
    expect(payload.summary).toContain("{{run-1.f1|sample_count}}");
  expect(analysisReport.mock.calls[2]?.[0].focus_refs).toEqual(["run-1.f1","run-1.f2","run-1.f3"]);
  expect(analysisExecute).not.toHaveBeenCalled();
});


it("核查方案从当轮目录绑定获取字段，不扩大取数，正文预览和草稿恢复分开处理", async () => {
  const {request, analysisReport, analysisExecute} = harness();
  catalogBindingView(request, [
    {code:"term",name:"续期分布",binding_ref:"term-binding"},
    {code:"date",name:"到账日期",binding_ref:"date-binding"},
    {code:"cost",name:"付息率",binding_ref:"cost-binding"},
  ]);
  const input = {body:"甲行{{e1.v1|change}}。",charts:[],interpretations:[
    {purpose:"follow_up" as const,evidence_refs:["e1.v1"],investigation:{inspect:["k1"],group_by:["k2"]}},
    {purpose:"hypothesis" as const,evidence_refs:["e1.v1"],investigation:{inspect:["k3"],contrast:["k9"]}},
  ]};
  const tool = createInquiryAnswerTool();
  analysisReport.mockResolvedValueOnce({kind:"analysis_report_preview",status:"succeeded",preview_text:"取值"});
  await createInquiryReportPreview()(input.body,request);
  await runTool(tool, input, request);
  await executeInquiryReport(input,request,undefined,true,undefined,true);
  expect(analysisReport).toHaveBeenCalledTimes(3);
  expect(analysisReport.mock.calls[0]?.[0].interpretations).toBeUndefined();
  for (const [payload] of analysisReport.mock.calls.slice(1)) {
    expect(payload.run_refs).toEqual(["run-1"]);
    expect(payload.interpretations).toMatchObject([
      {evidence_refs:["run-1.f1"],investigation:{inspect:["term-binding"],group_by:["date-binding"]}},
      {evidence_refs:["run-1.f1"],investigation:{inspect:["cost-binding"],contrast:[null]}},
    ]);
  }
  expect(analysisExecute).not.toHaveBeenCalled();
});


it("重建请求后只恢复当轮核查字段的目录引用，不能借用上一轮同名引用", async () => {
  const {request, analysisReport} = harness();
  const receipt = (key: string, code: string): AgentMessage => ({
    role:"toolResult",toolName:"metric_search",toolCallId:code,isError:false,content:[],timestamp:0,
    details:{kind:"analysis_catalog",status:"succeeded",candidate_map:[{code,name:code,binding_ref:key}],
      binding_map:{[key]:"signed-"+code,["code:"+code]:"signed-"+code}},
  });
  request.turnMessages = () => Promise.resolve([
    receipt("k3","past"), {role:"user",content:"本期调查",timestamp:1},
    receipt("k1","term"), receipt("k2","duration"),
  ]);
  const input = {body:"甲行{{e1.v1|change}}。",charts:[],interpretations:[
    {purpose:"follow_up" as const,evidence_refs:["e1.v1"],investigation:{inspect:["k1"],group_by:["k2","k3"]}},
  ]};
  await executeInquiryReport(input,request,undefined,true,undefined,true);
  expect(analysisReport.mock.calls[0]?.[0].interpretations).toMatchObject([
    {investigation:{inspect:["signed-term"],group_by:["signed-duration",null]}},
  ]);
});

it.each(["swap", "missing", "duplicate", "conflict"])("重建时只隔离错配的拟调查字段 %s", async variant => {
  const {request, analysisReport} = harness();
  const details = {kind:"analysis_catalog",status:"succeeded",
    candidate_map:[{code:"a",name:"甲",binding_ref:"k1"},{code:"b",name:"乙",binding_ref:"k2"}],
    binding_map:{k1:"signed-a",k2:"signed-b","code:a":"signed-a","code:b":"signed-b"} as Record<string,string>};
  if (variant==="swap") details.binding_map.k1="signed-b";
  if (variant==="missing") delete details.binding_map["code:a"];
  if (variant==="duplicate") details.candidate_map.push({code:"c",name:"丙",binding_ref:"k1"});
  const entries = variant === "conflict" ? [details,{...details,
    candidate_map:[{code:"c",name:"丙",binding_ref:"k1"}],binding_map:{k1:"signed-c","code:c":"signed-c"}}] : [details];
  request.turnMessages = () => Promise.resolve(entries.map(entry => ({role:"toolResult" as const,toolName:"metric_search",
    toolCallId:"search",isError:false,content:[],timestamp:0,details:entry})));
  const input = {body:"甲行{{e1.v1|change}}。",charts:[],interpretations:[
    {purpose:"follow_up" as const,evidence_refs:["e1.v1"],investigation:{inspect:["k1"],group_by:["k2"]}},
  ]};
  await executeInquiryReport(input,request,undefined,true,undefined,true);
  expect(analysisReport.mock.calls[0]?.[0].interpretations).toMatchObject([
    {investigation:{inspect:[null],group_by:["signed-b"]}},
  ]);
});

it("自动绑定仅展示编码，核查项可直接引用该编码，不能从中推断本轮短引用", async () => {
  const {request, analysisReport} = harness();
  catalogBindingView(request, [
    {code:"a",name:"资金来源",binding_ref:"signed-a"},
    {code:"b",name:"客户分类",binding_ref:"signed-b"},
  ], undefined, "code");
  const item = {purpose:"follow_up" as const,evidence_refs:["e1.v1"]};
  await runTool(createInquiryAnswerTool(),{body:"甲行{{e1.v1|change}}。",charts:[],interpretations:[
    {...item,investigation:{inspect:["a"],group_by:["b"]}},
    {...item,investigation:{inspect:["k1"],contrast:["signed-b"]}},
  ]},request);
  expect(analysisReport.mock.calls[0]?.[0].interpretations).toMatchObject([
    {investigation:{inspect:["signed-a"],group_by:["signed-b"]}},
    {investigation:{inspect:[null],contrast:[null]}},
  ]);
});


it.each(["lt", "gt"] as const)("待验方向 %s 不增加取数或改写正式比较", async sign => {
  const {request, analysisReport, analysisExecute} = harness();
  catalogBindingView(request, [
    {code: "change", name: "短期余额变动", binding_ref: "signed-change"},
  ]);
  const note = {
    purpose: "hypothesis" as const,
    evidence_refs: ["e1.v1"],
    investigation: {inspect: ["k1"], sign},
  };
  const input = {body: "甲行{{e1.v1|change}}。", interpretations: [note]};
  await runTool(createInquiryAnswerTool(), input, request);
  await executeInquiryReport(input, request, undefined, true, undefined, true);
  expect(analysisReport).toHaveBeenCalledTimes(2);
  for (const [payload] of analysisReport.mock.calls) {
    expect(payload.interpretations).toEqual([
      {...note, evidence_refs: ["run-1.f1"], investigation: {inspect: ["signed-change"], sign}},
    ]);
  }
  expect(analysisExecute).not.toHaveBeenCalled();
});


it.each(["same", "otherDay", "otherOrg", "otherCode", "empty", "named"])(
  "待查方向不越过独立补查中已有的同一坐标 %s", async variant => {
    const reference = {...source("aux"), inquiry_scope_role: "reference" as const};
    reference.metric_descriptors[0] = {
      binding_ref: "signed-child", code: "child", name: "子项较同期", unit: "元", value_basis: "较同期",
    };
    reference.evidence_items = reference.evidence_items.slice(0, 1).map(atom => ({
      ...atom, metric_code: variant === "otherCode" ? "other" : "child",
      date: variant === "otherDay" ? "2025-08-27" : atom.date,
      org_code: variant === "otherOrg" ? "B" : atom.org_code,
      value: variant === "empty" ? "" : "0",
    }));
    const {request, analysisReport} = harness([
      {ref: "e1", evidence: source()}, {ref: "e2", evidence: reference},
    ]);
    catalogBindingView(request, reference.metric_descriptors);
    const blocked = variant === "same" || variant === "named";
    const input = {body: "甲行{{e1.v1|change}}。", charts: [], interpretations: [{
      purpose: "hypothesis" as const, evidence_refs: ["e1.v1"],
      investigation: {inspect: [variant === "named" ? "child" : "k1"], sign: "lt" as const},
    }]};
    if (blocked) analysisReport.mockResolvedValue({
      kind: "business_report", status: "succeeded", public_answer: answer,
      partial_analysis: true, invalid_interpretations: [1],
      interpretation_issues: {"1": "investigation.inspect.1"}, report: {summary: answer},
    });
    const first = await executeInquiryReport(input, request);
    await executeInquiryReport(input, request, undefined, true, undefined, true);
    for (const [payload] of analysisReport.mock.calls) {
      expect(payload).toMatchObject({
        run_refs: ["run-1"], context_run_refs: [],
        interpretations: [{investigation: {inspect: [blocked ? null : "signed-child"]}}],
      });
    }
    if (blocked) {
      expect(first.content[0]?.text).toContain("仅修正 interpretations 第1段");
      expect(first.content[0]?.text).toContain("已有");
      expect(first.content[0]?.text).not.toContain("signed-child");
    }
  },
);


it("多处局部反馈均完整交给一次纠正，末段的查法、含义和限制不能被截去", async () => {
  const {request, analysisReport} = harness();
  const item = {purpose:"follow_up" as const, evidence_refs:["e1.v1"],
    investigation:{question:"应核实哪些条件", approach:"核对上期明细", condition:"待检验", rationale:"待查证"}};
  const issues = ["question", "approach", "condition", "rationale", "question+approach+condition+rationale"];
  analysisReport.mockResolvedValue({kind:"business_report", status:"succeeded", public_answer:answer,
    partial_analysis:true, invalid_interpretations:[1,2,3,4,5], report:{summary:answer},
    interpretation_issues:Object.fromEntries(issues.map((fields,i) => [i+1,"investigation."+fields]))});
  const result = await executeInquiryReport({body:"{{e1.v1}}",interpretations:issues.map(() => item)}, request);
  const first = result.content[0];
  if (first?.type !== "text") throw Error("缺少纠正反馈");
  const tail = first.text.split("第5段").at(-1);
  for (const key of issues.slice(0,4)) expect(tail).toContain("investigation."+key);
  expect(tail).not.toContain("待查证");
});

it.each(["question", "approach", "question+approach"])("调查参数有误只反馈对应字段 %s", async fields => {
  const {request, analysisReport, analysisExecute} = harness();
  const good = {purpose: "hypothesis" as const, evidence_refs: ["e1.v1"],
    investigation: {question: "成本变化能否解释差距", approach: "对照各项成本的同期数据。"}};
  const input = {body: "甲行{{e1.v1|change}}。", charts: [], interpretations: [good, {...good,
    investigation: {question: fields.includes("question") ? "核查{{foreign}}" : "到期是否集中",
      approach: fields.includes("approach") ? "核对30万元。" : "按存期核对。"}}]};
  analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", public_answer: answer,
    partial_analysis: true, invalid_interpretations: [2], interpretation_issues: {"2": "investigation." + fields},
    report: {summary: answer}});
  const result = await executeInquiryReport(input, request);
  const message = result.content[0];
  if (message?.type !== "text") throw new Error("未提供可操作的字段反馈");
  expect(message.text).toContain("仅修正 interpretations 第2段");
  expect(message.text).not.toMatch(/foreign|30万元|正文第|第1段|run-1/u);
  for (const field of ["question", "approach"]) {
    expect(message.text.includes("investigation." + field)).toBe(fields.includes(field));
  }
  request.turnMessages = () => Promise.resolve([failedAnswer]);
  const last = await executeInquiryReport(input, request);
  expect(last.details).toMatchObject({kind: "business_report", partial_analysis: true});
  expect(analysisExecute).not.toHaveBeenCalled();
  expect(analysisReport).toHaveBeenCalledTimes(2);
});

it.each(["coordinate", "value"])("正式变化独立交付时只反馈有误的展示 %s", async issue => {
  const {request, analysisReport, analysisExecute} = harness();
  const input = {body: "甲行{{e1.v1}}。", charts: [], interpretations: [
    {purpose: "follow_up" as const, evidence_refs: ["e1.v1"],
      investigation: {question: "收入结构是否有变化", approach: "按业务类型核对。"}},
    {text: "内部草稿{{e1.v2|change}}。{{e1.v1|cite}}", evidence_refs: ["e1.v1", "e1.v2"]},
  ]};
  analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", public_answer: answer,
    partial_analysis: true, invalid_interpretations: [2], interpretation_issues: {"2": "change." + issue},
    report: {summary: answer}});
  const first = await executeInquiryReport(input, request);
  const message = first.content[0];
  if (message?.type !== "text") throw Error("未收到正式变化纠错");
  expect(message.text).toContain("仅修正 interpretations 第2段");
  expect(message.text).toContain(issue === "coordinate" ? "比较期" : "方向");
  expect(message.text).toContain("e1.v2");
  expect(message.text).not.toMatch(/内部草稿|run-1|e1.v1|第1段|正文第/u);
  request.turnMessages = () => Promise.resolve([failedAnswer]);
  const last = await executeInquiryReport(input, request);
  expect(last.details).toMatchObject({kind: "business_report", partial_analysis: true});
  expect(analysisExecute).not.toHaveBeenCalled();
  expect(analysisReport).toHaveBeenCalledTimes(2);
});


it.each(["follow_up", "hypothesis"] as const)(
  "调查正文错放时只反馈问题和查法字段，原样重交不自动转换 %s", async purpose => {
    const {request, analysisReport, analysisExecute} = harness();
    const good = {purpose, evidence_refs: ["e1.v1"], investigation: {
      question: "期限是否错配", approach: "按客户穿透核实。",
    }};
    const input = {body: "甲行{{e1.v1|change}}。", charts: [], interpretations: [
      good, {purpose, text: "内部草稿", evidence_refs: ["e1.v1"]},
    ]};
    const verified = {kind: "business_report", status: "succeeded", public_answer: answer,
      partial_analysis: true, invalid_interpretations: [2], interpretation_issues: {"2": "unverified"},
      report: {summary: answer, body_evidence: [{paragraph: 1, evidence_refs: ["run-1.f1"]}]}};
    analysisReport.mockResolvedValue(verified);
    const attempt = await executeInquiryReport(input, request);
    const hint = attempt.content[0];
    if (hint?.type !== "text") throw Error("没有字段反馈");
    expect(hint.text).toContain("仅修正 interpretations 第2段");
    for (const field of ["text", "investigation.question", "investigation.approach"])
      expect(hint.text).toContain(field);
    expect(hint.text).not.toMatch(/内部草稿|第1段|run-1|正文第/u);
    request.turnMessages = () => Promise.resolve([failedAnswer]);
    const final = await executeInquiryReport(input, request);
    expect(final.details).toMatchObject({kind: "business_report", partial_analysis: true});
    expect(analysisReport).toHaveBeenCalledTimes(2);
    expect(analysisExecute).not.toHaveBeenCalled();
    for (const [payload] of analysisReport.mock.calls) {
      expect(payload).toHaveProperty("interpretations.0.investigation", good.investigation);
      expect(payload).not.toHaveProperty("interpretations.1.investigation");
    }
  },
);


it.each(["visible", "direction", "sample", "note", "other", "number", "observation"])(
  "错放调查只对原正文实际展示的事实提示结构问题 %s", async variant => {
    const {request, analysisReport, analysisExecute} = harness();
    const purpose = variant === "observation" ? "observation" as const : "hypothesis" as const;
    const input = {
      body: "甲行{{e1.v1|change}}。", charts: [],
      interpretations: [{purpose, evidence_refs: ["e1.v1"], text: "待查原稿"}],
    };
    const record = {
      paragraph: 1, evidence_refs: [variant === "other" ? "run-1.f2" : "run-1.f1"],
      ...(variant === "sample" ? {displayed_refs: []} : {}),
      ...(variant === "note" ? {interpretation_index: 2} : {}),
      ...(variant === "direction" ? {chart_refs: []} : {}),
    };
    analysisReport.mockResolvedValue({
      kind: "business_report", status: "succeeded", public_answer: answer,
      invalid_interpretations: [1], partial_analysis: true,
      interpretation_issues: {"1": variant === "number" ? "number" : "unverified"},
      report: {summary: answer, body_evidence: [record]},
    });
    const attempt = await executeInquiryReport(input, request);
    const hint = attempt.content[0];
    if (hint?.type !== "text") throw Error("缺工具回执");
    if (["visible", "direction", "number"].includes(variant)) {
      expect(hint.text).toContain("investigation.question");
      expect(hint.text).toContain("investigation.approach");
      expect(hint.text).not.toContain("待查原稿");
      if (variant === "number") expect(hint.text).toContain("数字");
    } else {
      expect(attempt.details).toMatchObject({kind: "business_report", partial_analysis: true});
    }
    expect(analysisReport).toHaveBeenCalledOnce();
    expect(analysisExecute).not.toHaveBeenCalled();
  },
);


it("同条调查错查法和多个错目录项只反馈一次且不回显原文或内部引用", async () => {
  const {request, analysisReport, analysisExecute} = harness();
  catalogBindingView(request, [{code:"term", name:"续存期限", binding_ref:"issued-term"}]);
  const note = {purpose: "follow_up" as const, evidence_refs: ["e1.v1"],
    investigation: {question: "期限分布是否变化", approach: "分月份核实。"}};
  const input = {body:"甲行{{e1.v1|change}}。",charts:[],interpretations:[note, {...note,
    investigation: {question:"续期是否集中", approach:"核对30万元。", inspect:["k1"],
      group_by:["k7"], contrast:["k8","k9"]}}]};
  analysisReport.mockResolvedValue({kind: "business_report", status: "succeeded", public_answer: answer,
    partial_analysis: true, invalid_interpretations: [2], report: {summary: answer},
    interpretation_issues: {"2": "investigation.approach+group_by.1+contrast.1+contrast.2"}});
  const result: unknown = await runTool(createInquiryAnswerTool(), input, request);
  expect(analysisReport.mock.calls[0]?.[0].interpretations).toMatchObject([
    {purpose: note.purpose}, {investigation:{inspect:["issued-term"],group_by:[null],contrast:[null,null]}}]);
  expect(result).toHaveProperty("content.0.text", expect.stringContaining("仅修正 interpretations 第2段"));
  for (const field of ["approach","group_by","contrast"])
    expect(result).toHaveProperty("content.0.text", expect.stringContaining("investigation." + field));
  expect(result).toHaveProperty("content.0.text", expect.stringMatching(/contrast.*1.*2/u));
  expect(result).not.toHaveProperty("content.0.text",
    expect.stringMatching(/investigation.question|30万元|issued-term|k[789]|正文第|第1段/u));
  request.turnMessages = () => Promise.resolve([failedAnswer]);
  const last = await executeInquiryReport(input, request);
  expect(last.details).toMatchObject({kind: "business_report", partial_analysis: true});
  expect(analysisReport).toHaveBeenCalledTimes(2);
  expect(analysisExecute).not.toHaveBeenCalled();
});
