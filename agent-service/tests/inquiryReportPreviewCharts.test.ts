import { describe, expect, it, vi } from "vitest";
import { BackendApiError, type BackendClient } from "../src/backendClient.js";
import { createInquiryReportPreview, createInquiryReportTool, executeInquiryReport } from "../src/inquiry/reportTool.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";

function fixture(comparison = false) {
  const evidence = {
    kind: "analysis_evidence",
    status: "succeeded",
    run_ref: "run",
    execution_turn_id: "op-1",
    metric_descriptors: ["M1", "M2"].map((code) => ({
      code,
      name: code,
      unit: "元",
      value_basis: comparison ? "较同期" : "current",
    })),
    evidence_items: [
      ...["M1", "M2"].flatMap((metric) =>
        ["A", "B"].map((org) => ({
          ref: `${metric}.${org}`,
          type: "fact",
          metric_code: metric,
          metric_name: metric,
          org_code: org,
          org_name: org,
          date: "2026-08-31",
          unit: "元",
          value: "1.2500",
          display: "1.2500元",
        })),
      ),
      ...(comparison ? ["A", "B"].map(org => ({
        ref: `judgment.${org}`, type: "observation", judgment_kind: "comparison_direction", input_refs: [`M1.${org}`],
      })) : []),
    ],
  };
  const analysisReport = vi.fn<BackendClient["analysisReport"]>();
  const request = testRequestContext(
    { analysisReport } as unknown as BackendClient,
    new MemoryCommandBridge(),
    {
      answerEvidence: () => Promise.resolve([{ ref: "e1", evidence }]),
      answerStream: { callSeq: 1, mode: "text" },
    },
  );
  return { request, analysisReport, preview: createInquiryReportPreview() };
}
const first = "## 规模\n\n甲{{M1.A}}，乙{{M1.B}}。";
const second = "## 盈利\n\n甲{{M2.A}}，乙{{M2.B}}。";
const response = (metric: string, title: string) => ({
  kind: "analysis_report_preview",
  status: "succeeded",
  preview_text: `## ${title}\n\n甲1.2500元，乙1.2500元。`,
  body_evidence: [
    { paragraph: 1, evidence_refs: [] },
    { paragraph: 2, evidence_refs: [`${metric}.A`, `${metric}.B`] },
  ],
});

describe("已核验预览图表", () => {
  it.each([
    '<analysis_chart>\n<invoke name="analysis_chart">\n</invoke>\n</analysis_chart>',
    '<｜DSML｜tool_calls>\n<｜DSML｜invoke name="analysis_chart">\n<｜DSML｜parameter name="type">bar',
  ])("误入正文的图表协议不能预览或签发，已有事实可在纠正后展示 %s", async markup => {
    const test = fixture();
    const body = first + "\n\n" + markup;
    test.analysisReport.mockImplementation(payload => Promise.resolve(payload.preview
      ? response("M1", "规模")
      : {kind: "business_report", status: "succeeded",
        public_answer: "已核实的规模。", report: {summary: "已核实的规模。"}}));
    expect(await test.preview(body, test.request)).toBeUndefined();
    expect(await executeInquiryReport({body}, test.request)).toMatchObject({
      details: {status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_FORMAT", retryable: true},
    });
    expect(test.analysisReport).not.toHaveBeenCalled();
    await executeInquiryReport({body: first, charts: []}, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0].summary).toContain("{{M1.A}}");
  });

  it("当前查询的自然前言要等同段来源到达后再发布", async () => {
    const test = fixture(true);
    test.analysisReport.mockResolvedValue({
      kind: "analysis_report_preview", status: "succeeded", preview_text: "净收入较同期减少。",
    });
    const claim = "净收入同比增长。";
    expect(await test.preview(claim, test.request)).toBeNull();
    expect(test.analysisReport).not.toHaveBeenCalled();
    expect(await test.preview(claim + "{{e1.v1|cite}}", test.request)).toBe("净收入较同期减少。");
  });

  it("已核实的缺口可直接说明，缺口本身不能为尚无引用的方向草稿作证", async () => {
    const test = fixture();
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: {
      kind: "analysis_evidence", status: "succeeded", run_ref: "run", execution_turn_id: "op-1",
      metric_descriptors: [], evidence_items: [{ref: "run.gap", type: "gap", display: "未查到同期值。"}],
    }}]);
    test.analysisReport.mockResolvedValue({
      kind: "analysis_report_preview", status: "succeeded", preview_text: "未查到同期值。",
    });
    expect(await test.preview("净收入增长。", test.request)).toBeNull();
    expect(await test.preview("{{run.gap}}", test.request)).toBe("未查到同期值。");
    expect(test.analysisReport).toHaveBeenCalledOnce();
  });

  it.each([
    ["甲较同期{{e1.v1|direction}}、乙较同期{{e1.v2|direction}}。", "甲较同期{{M1.A|direction}}、乙较同期{{M1.B|direction}}。"],
    ["甲和乙的变动已核对。{{e1.v1|cite}}{{e1.v2|cite}}", "甲和乙的变动已核对。{{M1.A|cite}}{{M1.B|cite}}"],
    ["甲{{e1.j1}}、乙{{e1.j2}}。", "甲{{judgment.A}}、乙{{judgment.B}}。"],
  ])("只展示方向或出处的事实保留核验，预览与终稿均不自动展示其金额：%s", async (body, summary) => {
    const test = fixture(true);
    const body_evidence = [{
      paragraph: 1, evidence_refs: ["M1.A", "M1.B", ...(body.includes(".j") ? ["judgment.A", "judgment.B"] : [])], chart_refs: [],
    }];
    test.analysisReport.mockResolvedValueOnce({
      kind: "analysis_report_preview", status: "succeeded", preview_text: "已核验变化。", body_evidence,
    }).mockResolvedValueOnce({
      kind: "business_report", status: "succeeded", public_answer: "已核验变化。",
      report: {summary: "已核验变化。", body_evidence},
    });
    expect(await test.preview(body, test.request)).toMatchObject({charts: []});
    const result = await executeInquiryReport({body}, test.request);
    expect(result).toHaveProperty("details.report.charts", []);
    expect(test.analysisReport.mock.calls.map(([input]) => input.summary)).toEqual([summary, summary]);
  });

  it.each([true, false])("方向恢复仅按局部核验模式提交原稿，不发布未核验阈值：%s", async (preserve) => {
    const test = fixture(true);
    test.analysisReport.mockResolvedValue({
      kind: "business_report", status: "succeeded", public_answer: "已核验变化。", partial_analysis: true,
      report: {summary: "已核验变化。", body_evidence: [
        {paragraph: 1, evidence_refs: ["M1.A", "M1.B", "judgment.B"], chart_refs: []},
      ]},
    });
    const body = "未经核验的阈值999元。\n\n甲较同期{{e1.v1|direction}}，乙{{e1.j2}}。";
    const result = await executeInquiryReport({body}, test.request, undefined, true, undefined, preserve);
    const payload = test.analysisReport.mock.calls[0]?.[0];
    expect(payload).toMatchObject(preserve ? {
      fallback: true, preserve_valid_conclusions: true,
      summary: "未经核验的阈值999元。\n\n甲较同期{{M1.A|direction}}，乙{{judgment.B}}。",
    } : {fallback: true, concise_incomplete: true, summary: "", sections: [], fact_bindings: []});
    expect(result).toHaveProperty("details.public_answer", expect.not.stringMatching(/999|未经核验/u));
    expect(result).toHaveProperty("details.report.charts", []);
  });

  it("旧出处格式恢复时由后端辨别有数值的引用，未知来源单独剔除", async () => {
    const test = fixture(true);
    test.analysisReport.mockResolvedValue({
      kind: "business_report", status: "succeeded", public_answer: "重新核验后取得的事实。",
      report: {summary: "重新核验后取得的事实。", body_evidence: []},
    });
    const result = await executeInquiryReport({
      body: "甲变动为1.2500元{{e1.v1|cite}}，乙的方向见{{e1.v2|cite}}。\n\n未经核验的归因。未知{{e9.v1}}。",
    }, test.request, undefined, true, undefined, true);
    const payload = test.analysisReport.mock.calls[0]?.[0];
    expect(payload).toMatchObject({
      fallback: true, preserve_valid_conclusions: true, focus_refs: ["M1.A", "M1.B"], run_refs: ["run"],
    });
    expect(payload?.summary).toContain("1.2500元{{M1.A|cite}}");
    expect(payload?.summary).toContain("{{M1.B|cite}}");
    // 未知引用留在原段供后端隔离，不能加入核验范围或进入公开正文。
    expect(payload?.summary).toContain("未知{{e9.v1}}");
    expect(result).toHaveProperty("details.public_answer", "重新核验后取得的事实。");
  });

  it("金额再次显式展示或已选图时保留数值图", async () => {
    const test = fixture(true);
    test.analysisReport.mockImplementation((input) => Promise.resolve({
      kind: "business_report", status: "succeeded", public_answer: "已核验变化。",
      report: {summary: "已核验变化。", body_evidence: [{
        paragraph: 1, evidence_refs: ["M1.A", "M1.B"],
        chart_refs: typeof input.summary === "string" && input.summary.includes("|signed") ? ["M1.A", "M1.B"] : [],
      }]},
    }));
    const body = "甲较同期{{e1.v1|direction}}、乙较同期{{e1.v2|direction}}。";
    for (const args of [
      {body: body + "两项具体变化分别为{{e1.v1|signed}}、{{e1.v2|signed}}。"},
      {body, chart: {type: "bar" as const, evidence_refs: ["e1.v1", "e1.v2"]}},
    ]) {
      expect(await executeInquiryReport(args, test.request)).toMatchObject({
        details: {report: {charts: [{source_refs: ["M1.A", "M1.B"]}]}},
      });
    }
  });

  it.each(["money", "raw"])("预览保留比较展示语义并解析同一事实的别名 %s", async (format) => {
    const test = fixture();
    test.analysisReport.mockResolvedValue(response("M1", "变动"));
    await test.preview(`变化{{e1.v1|change|format=${format}}}，差额{{e1.v1|signed}}。`, test.request);
    expect(test.analysisReport.mock.calls[0]?.[0]).toMatchObject({
      summary: "变化{{M1.A|change}}，差额{{M1.A|signed}}。",
      explicit_comparison_values: true,
    });
    expect(test.analysisReport.mock.calls[0]?.[0].value_formats).toEqual(format === "raw" ? [{ref: "M1.A", kind: "raw"}] : undefined);
  });

  it("选图参数尚未确定时照常预览正文，暂不自动配图", async () => {
    const test = fixture();
    test.analysisReport.mockResolvedValue(response("M1", "规模"));
    expect(await test.preview(first, test.request, undefined, false)).toEqual(response("M1", "规模").preview_text);
  });

  it("模型先选了图，也不能绕过本轮纯文字要求或使用无效图集", async () => {
    const test = fixture();
    test.analysisReport.mockResolvedValue(response("M1", "规模"));
    const selections = [{type: "bar", evidence_refs: ["M1.A", "M1.B"]}];
    const text = response("M1", "规模").preview_text;
    expect(await test.preview(first, test.request, undefined, { selections: [...selections, {}] })).toBe(text);
    test.request.inquirySummaryOnly = true;
    expect(await createInquiryReportPreview()(first, test.request, undefined, { selections })).toBe(text);
  });

  it.each(["none", "auto"] as const)("普通正文前置选图和专题自动配图都遵守本轮配图偏好 %s", async preference => {
    const test = fixture();
    test.request.turnMessages = () => Promise.resolve([{
      role: "toolResult", toolName: "metric_query", toolCallId: "query", timestamp: 1, isError: false, content: [],
      details: {
        inquiry_chart_preference: preference,
        inquiry_target_snapshot: {
          version: 1, ref: "target:op-1", operationId: "op-1", sourceQuestion: "比较两家银行", topic: "规模",
          organizations: {codes: ["A", "B"], names: ["甲", "乙"]},
          time: {date_selection: "exact", start: "2026-08-31", end: "2026-08-31"},
        },
      },
    }]);
    const body = first.replace("## 规模", "# 规模");
    const verified = {...response("M1", "规模"), preview_text: "# 规模\n\n甲1.2500元，乙1.2500元。"};
    test.analysisReport.mockResolvedValueOnce(verified).mockResolvedValueOnce({
      kind: "business_report", status: "succeeded", public_answer: verified.preview_text, partial_analysis: false,
      report: {summary: verified.preview_text, body_evidence: verified.body_evidence},
    });
    const preview = await test.preview(body, test.request, undefined, true, "report_body");
    expect(typeof preview === "string" ? preview : preview?.text).toBe(verified.preview_text);
    const charts = typeof preview === "object" ? preview?.charts ?? [] : [];
    expect(charts).toHaveLength(preference === "none" ? 0 : 1);
    const result: unknown = await runTool(createInquiryReportTool(), {body, document_kind: "report"}, test.request);
    expect(result).toHaveProperty("details.report.charts", charts);
    test.analysisReport.mockResolvedValueOnce(response("M1", "规模"));
    const selected = await createInquiryReportPreview()(first, test.request, undefined, {
      selections: [{type: "bar", evidence_refs: ["M1.A", "M1.B"]}],
    });
    expect(typeof selected === "string" ? selected : selected?.text).toBe(response("M1", "规模").preview_text);
    const selectedCharts = typeof selected === "object" ? selected?.charts ?? [] : [];
    expect(selectedCharts.map(chart => chart.source_refs)).toEqual(preference === "none" ? [] : [["M1.A", "M1.B"]]);
  });

  it("首个章节核验后即可配图，未进入正文的指标不提前展示", async () => {
    const test = fixture();
    test.analysisReport.mockResolvedValue(response("M1", "规模"));
    const result = await test.preview(first, test.request);
    expect(result).toMatchObject({
      text: "## 规模\n\n甲1.2500元，乙1.2500元。",
      charts: [
        {
          type: "bar",
          source_refs: ["M1.A", "M1.B"],
          placement: { after_paragraph: 2 },
          points: [
            { name: "A", value: "1.2500" },
            { name: "B", value: "1.2500" },
          ],
        },
      ],
    });
    expect(result).toHaveProperty("charts.length", 1);
  });

  it("缓存章节的引用与新增段号正确合并，旧图来源和位置稳定", async () => {
    const test = fixture();
    test.analysisReport
      .mockResolvedValueOnce(response("M1", "规模"))
      .mockResolvedValueOnce(response("M2", "盈利"));
    const initial = await test.preview(first, test.request);
    const next = await test.preview(first + "\n\n" + second, test.request);
    expect(test.analysisReport.mock.calls[1]?.[0].summary).toBe(second);
    expect(next).toHaveProperty("charts.length", 2);
    expect(next).toMatchObject({
      charts: [
        { source_refs: ["M1.A", "M1.B"], placement: { after_paragraph: 2 } },
        { source_refs: ["M2.A", "M2.B"], placement: { after_paragraph: 4 } },
      ],
    });
    if (typeof initial !== "object" || !initial || typeof next !== "object" || !next)
      throw new Error("缺少图表预览");
    expect(next.charts?.[0]).toEqual(initial.charts?.[0]);
  });

  it("无引用的已核验正文明确发送空图集，不能从草稿引用构图", async () => {
    const test = fixture();
    test.analysisReport.mockResolvedValue({
      ...response("M1", "规模"),
      body_evidence: [
        { paragraph: 1, evidence_refs: [] },
        { paragraph: 2, evidence_refs: [] },
      ],
    });
    expect(await test.preview(first, test.request)).toMatchObject({ charts: [] });
  });

  it("权限失败不产出图文预览", async () => {
    const test = fixture();
    const error = new BackendApiError(403, "禁止访问", "FORBIDDEN");
    test.analysisReport.mockRejectedValue(error);
    await expect(test.preview(first, test.request)).rejects.toBe(error);
  });

  it.each([undefined, [{ paragraph: 4, evidence_refs: ["M1.A", "M1.B"] }]])(
    "旧后端或无效段号只交付文字",
    async (mapping) => {
      const test = fixture();
      test.analysisReport.mockResolvedValue({ ...response("M1", "规模"), body_evidence: mapping });
      expect(await test.preview(first, test.request)).toBe("## 规模\n\n甲1.2500元，乙1.2500元。");
    },
  );

  it("后端映射中途缺失时明确清除已发布图集", async () => {
    const test = fixture();
    test.analysisReport
      .mockResolvedValueOnce(response("M1", "规模"))
      .mockResolvedValueOnce({ ...response("M2", "盈利"), body_evidence: undefined });
    await test.preview(first, test.request);
    expect(await test.preview(first + "\n\n" + second, test.request)).toMatchObject({ charts: [] });
  });

  it("前文无映射时新增段映射不能补认前文草稿", async () => {
    const test = fixture();
    test.analysisReport
      .mockResolvedValueOnce({ ...response("M1", "规模"), body_evidence: undefined })
      .mockResolvedValueOnce(response("M2", "盈利"));
    await test.preview(first, test.request);
    expect(await test.preview(first + "\n\n" + second, test.request)).toBe(
      "## 规模\n\n甲1.2500元，乙1.2500元。\n\n## 盈利\n\n甲1.2500元，乙1.2500元。",
    );
  });

  it("预览被撤回后晚到的核验响应不生成图，也不写入下次缓存", async () => {
    const test = fixture();
    let complete!: (value: Record<string, unknown>) => void;
    test.analysisReport.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const controller = new AbortController();
    const pending = test.preview(first, test.request, controller.signal);
    await vi.waitFor(() => expect(test.analysisReport).toHaveBeenCalledOnce());
    controller.abort();
    complete(response("M1", "规模"));
    await expect(pending).rejects.toThrow();
    test.analysisReport.mockResolvedValue(response("M2", "盈利"));
    await test.preview(first + "\n\n" + second, test.request);
    expect(test.analysisReport.mock.calls[1]?.[0].summary).toBe(first + "\n\n" + second);
  });
});
