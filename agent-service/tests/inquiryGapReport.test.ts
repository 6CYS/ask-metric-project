import { describe, expect, it, vi } from "vitest";
import { inquiryBatchGaps, inquirySourceGaps } from "../src/tools/partialAnalysis.js";
import { type BackendClient } from "../src/backendClient.js";
import { createInquiryReportTool } from "../src/inquiry/reportTool.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";

// 隔离后端边界，仅检查已鉴权回执如何交给报告服务。
function fixture(withValue = false) {
  const analysisReport = vi.fn().mockResolvedValue({
    kind: "business_report",
    status: "succeeded",
    public_answer: "所查日期没有可用数据。",
    report: { summary: "所查日期没有可用数据。", sections: [], body_evidence: [] },
    gaps: [],
  });
  const backend = { analysisReport } as unknown as BackendClient;
  const sources = [
    {
      ref: "e1",
      evidence: {
        kind: "analysis_evidence",
        status: "succeeded",
        run_ref: "historical-gap",
        scope_id: "old-operation",
        execution_turn_id: "old-operation",
        result_reused: true,
        org_codes: ["O2"],
        org_names: ["另一机构"],
        rows: [],
        analysis_date: null,
        requested_start: "2026-07-31",
        requested_end: "2026-07-31",
        date_selection: "exact",
        metric_descriptors: [{ binding_ref: "corporate", code: "corporate", name: "对公存款" }],
        evidence_items: [
          { ref: "old.g1", type: "gap", display: "对公存款在所查日期没有可用数据。" },
          ...(withValue ? [{ ref: "old.f1", type: "fact", value: "100", display: "100元" }] : []),
        ],
      },
    },
  ];
  const request = testRequestContext(backend, new MemoryCommandBridge(), {
    answerEvidence: () => Promise.resolve(sources),
  });
  return { analysisReport, request };
}

describe("历史缺数报告", () => {
  it.each(["所查日期没有可用数据。", "所查日期没有可用数据。{{e1.v1|cite}}"])(
    "纯缺数来源允许交付并保留原运行和缺数引用：%s",
    async (body) => {
      const test = fixture();
      const result: unknown = await runTool(
        createInquiryReportTool(),
        { body, charts: [] },
        test.request,
      );
      expect(result).toHaveProperty("terminate", true);
      expect(test.analysisReport).toHaveBeenCalledWith(
        expect.objectContaining({
          run_refs: ["historical-gap"],
          context_run_refs: ["historical-gap"],
          focus_refs: ["old.g1"],
        }),
        expect.anything(),
      );
    },
  );

  it("混合历史值仍需显式引用，不能由缺数原子带入旧金额", async () => {
    const test = fixture(true);
    const result: unknown = await runTool(
      createInquiryReportTool(),
      { body: "余额为100元。" },
      test.request,
    );
    expect(result).toHaveProperty("details.error_code", "ANALYSIS_REPORT_REFERENCE");
    expect(test.analysisReport).not.toHaveBeenCalled();
  });
});


function batch(status: string, key: string, units?: Record<string, string>, complete = true) {
  const codes = Object.keys(units ?? {});
  return {role: "toolResult" as const, toolName: "metric_query", toolCallId: key, timestamp: 0,
    isError: false, content: [], details: {kind: "analysis_evidence", status, execution_turn_id: "turn",
      query_key: key, complete, requested_metric_codes: codes, requested_metric_names: codes,
      ...(units ? {batch_metric_keys: units} : {})}};
}

it("同范围拆开补查只消除已确认的指标，保留原批次和未完成项", () => {
  const failed = batch("failed", "ab", {存款: "A-scope", 贷款: "B-scope"});
  const paid = batch("succeeded", "a", {存款: "A-scope"});
  const wrongTime = batch("succeeded", "b-other", {贷款: "B-other-date"});
  const unfinished = batch("succeeded", "b", {贷款: "B-scope"}, false);
  const restored = batch("succeeded", "b", {贷款: "B-scope"});
  const remains = inquiryBatchGaps([failed, paid, wrongTime, unfinished], "turn");
  expect(remains.join(" ")).toContain("贷款");
  expect(remains.join(" ")).not.toContain("存款");
  expect(inquiryBatchGaps([failed, paid, restored], "turn")).toEqual([]);
  expect(inquiryBatchGaps([failed, batch("succeeded", "ab")], "turn")).toEqual([]);
});

it.each([
  {requested:["B","D"], completed:["B","D"], gaps:0},
  {requested:["B","C"], completed:["B","C"], gaps:1},
  {requested:["B","C"], completed:["C"], gaps:1},
  {requested:["B","D"], completed:["D"], gaps:1},
])("复用和新查按整批选择消除歧义 $requested $completed", ({requested,completed,gaps}) => {
  const base = batch("succeeded","start");
  const scope = {binding_scope:"same", execution_turn_id:"turn", kind:"semantic_results"};
  const first = {...base, details:{...scope, status:"partial", results:[base.details],
    unresolved_metrics:[{term:"多口径",candidates:[{code:"B"},{code:"C"}]}]}};
  const mixed = {...base, details:{...scope, status:"succeeded",
    query_progress:{requested_metric_codes:requested,completed_metric_codes:completed},
    results:[{...batch("succeeded","new").details,binding_scope:"same",metric_descriptors:[{code:requested[1]}]}]}};
  expect(inquiryBatchGaps([first,mixed],"turn")).toHaveLength(gaps);
});

it("同一已接纳目标重新绑定成功后清除旧目录异常，其他目标和机构缺口仍披露", () => {
  const source = (ref: string, target: string, notice?: string, unavailable?: string[]) => ({
    ref, evidence: {kind: "analysis_evidence", status: "succeeded", execution_turn_id: "t1",
      inquiry_target: {target_ref: target}, catalog_service_notice: notice,
      unavailable_target_metrics: unavailable, unresolved_org_notice: "有机构未识别。"},
  });
  const first = source("e1","A","目录未响应。",["指标甲"]);
  const second = source("e2","B","目标乙未查完。",["指标乙"]);
  const later = source("e3","A");
  const gaps = inquirySourceGaps([first, second, later]);
  expect(gaps).toContain("有机构未识别。");
  expect(gaps).toContain("目标乙未查完。");
  expect(gaps.join(" ")).toContain("指标乙");
  expect(gaps.join(" ")).not.toContain("目录未响应");
  expect(gaps.join(" ")).not.toContain("指标甲");
});

it("同时出现目录故障和正式指标缺口时只核销同机构同期间已补查的指标", () => {
  const conditions = {
    kind: "analysis_evidence", status: "succeeded", execution_turn_id: "t1",
    inquiry_target: { target_ref: "A" }, inquiry_date: { date_selection: "exact", start: "2026-07-31", end: "2026-07-31" },
    inquiry_scope: { codes: ["bank"] },
  };
  const failed = { ref: "e1", evidence: { ...conditions,
    unavailable_target_metrics: ["指标甲"], unavailable_target_metric_codes: ["A"],
    catalog_service_metric_codes: ["B", "C"], catalog_service_notice: "目录未能核验指标乙和指标丙。",
  } };
  const recovered = { ref: "e2", evidence: { ...conditions, complete: true, metric_descriptors: [{ code: "B" }] } };
  const otherBank = { ...recovered, evidence: { ...recovered.evidence, inquiry_scope: { codes: ["other"] } } };
  expect(inquirySourceGaps([failed, otherBank])).toContain("目录未能核验指标乙和指标丙。");
  const remaining = inquirySourceGaps([failed, recovered]);
  expect(remaining).toHaveLength(2);
  expect(remaining.join(" ")).toContain("指标甲");
  expect(remaining.join(" ")).toContain("核验C的绑定");
  const complete = { ...recovered, evidence: { ...recovered.evidence,
    metric_descriptors: ["A", "B", "C"].map(code => ({ code })),
  } };
  expect(inquirySourceGaps([failed, complete])).toEqual([]);
});
