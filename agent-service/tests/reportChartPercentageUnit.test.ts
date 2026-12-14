import { describe, expect, it } from "vitest";
import { buildReportChart, presentReportCharts } from "../src/analysis/reportCharts.js";

function source(role?: string, atomRole?: string, encoding = "ratio") {
  return {
    ref: "e1",
    evidence: {
      kind: "analysis_evidence",
      status: "succeeded",
      metric_descriptors: [
        {
          code: "M1",
          name: "测试比率",
          unit: "%",
          value_encoding: encoding,
          value_basis: role ? "较同期" : "当日数",
          ...(role ? { analysis_hint: { comparison: "yoy", comparison_role: role } } : {}),
        },
      ],
      evidence_items: ["A", "B"].map((org, index) => ({
        ref: `M1.${org}`,
        type: atomRole ? "calculation" : "fact",
        metric_code: "M1",
        metric_name: "测试比率",
        org_code: org,
        org_name: org,
        date: "2026-08-27",
        unit: "%",
        value: index === 0 ? "0.0035979381" : "0.0001895304",
        display:
          role === "difference" ? (index === 0 ? "0.36个百分点" : "0.02个百分点") : "原始显示",
        ...(atomRole ? { comparison: "yoy", comparison_role: atomRole } : {}),
      })),
    },
  };
}

describe("百分比图轴单位取正式比较角色", () => {
  it.each([
    { role: undefined, unit: "%" },
    { role: "difference", unit: "个百分点" },
    { role: "rate", unit: "%" },
  ])("$role使用$unit并保留已归一的精确数值", ({ role, unit }) => {
    const result = buildReportChart([source(role)], {
      type: "bar",
      evidence_refs: ["M1.A", "M1.B"],
    });
    expect(result.charts).toMatchObject([
      {
        type: "bar",
        unit,
        source_refs: ["M1.A", "M1.B"],
        points: [
          { name: "A", value: "0.35979381" },
          { name: "B", value: "0.01895304" },
        ],
      },
    ]);
  });

  it("计算原子的rate角色优先于原指标的差额角色", () => {
    expect(
      buildReportChart([source("difference", "rate")], {
        type: "bar",
        evidence_refs: ["M1.A", "M1.B"],
      }).charts,
    ).toMatchObject([{ unit: "%" }]);
  });

  it("计算原子的difference角色使百分比差额使用百分点", () => {
    expect(
      buildReportChart([source(undefined, "difference")], {
        type: "bar",
        evidence_refs: ["M1.A", "M1.B"],
      }).charts,
    ).toMatchObject([{ unit: "个百分点" }]);
  });

  it("正式口径缺少差额角色时不根据名称、期间或显示文案推断百分点", () => {
    const input = source();
    input.evidence.metric_descriptors[0]!.value_basis = "较同期";
    input.evidence.metric_descriptors[0]!.name = "比率同比差额";
    input.evidence.evidence_items.forEach((atom) => {
      atom.display = "0.36个百分点";
    });
    expect(
      buildReportChart([input], { type: "bar", evidence_refs: ["M1.A", "M1.B"] }).charts,
    ).toMatchObject([{ unit: "%" }]);
  });

  it("percent编码的差额不再乘100，未知编码仍拒绝绘图", () => {
    expect(
      buildReportChart([source("difference", undefined, "percent")], {
        type: "bar",
        evidence_refs: ["M1.A", "M1.B"],
      }).charts,
    ).toMatchObject([
      { unit: "个百分点", points: [{ value: "0.0035979381" }, { value: "0.0001895304" }] },
    ]);
    expect(
      buildReportChart([source("difference", undefined, "")], {
        type: "bar",
        evidence_refs: ["M1.A", "M1.B"],
      }).charts,
    ).toEqual([]);
  });
});

describe("图表与报告比例展示", () => {
  const refs = ["M1.A", "M1.B"];
  const firstRaw = {kind: "raw", unit: "%", value: "0.0035979381", display: "0.0035979381（源比值）"};
  const secondRaw = {kind: "raw", unit: "%", value: "0.0001895304", display: "0.0001895304（源比值）"};
  const firstPercent = {kind: "ratio", unit: "%", value: "0.35979381", display: "0.36%"};
  const secondPercent = {kind: "ratio", unit: "%", value: "0.01895304", display: "0.02%"};

  it.each([
    ["部分原值", undefined, firstRaw, secondPercent],
    ["全部原值", undefined, firstRaw, secondRaw],
    ["较同期差额原值", "difference", firstRaw, secondRaw],
  ] as const)("%s不能将源比值直接放到百分比或百分点坐标轴", (_title, role, first, second) => {
    const {charts} = buildReportChart([source(role)], {type: "bar", evidence_refs: refs});
    const rendered = presentReportCharts(charts, {"M1.A": first, "M1.B": second});
    expect(rendered).toMatchObject([{
      unit: role ? "个百分点" : "%", source_refs: refs,
      points: [{value: "0.35979381"}, {value: "0.01895304"}],
    }]);
    expect(rendered).toEqual(charts);
  });

  it("正常展示使用后端舍入标签，坐标仍保留完整精度", () => {
    const {charts} = buildReportChart([source()], {type: "bar", evidence_refs: refs});
    expect(presentReportCharts(charts, {"M1.A": firstPercent, "M1.B": secondPercent})).toMatchObject([{
      unit: "%", points: [
        {value: "0.35979381", display: "0.36%"},
        {value: "0.01895304", display: "0.02%"},
      ],
    }]);
  });

  it("分组图任一机构使用原值时矩阵仍保持同一刻度", () => {
    const input = source();
    const {metric_descriptors: metrics, evidence_items: items} = input.evidence;
    metrics.push({...metrics[0]!, code: "M2", name: "另一比率"});
    items.push(...items.map(item => ({...item, metric_code: "M2", metric_name: "另一比率", ref: "M2." + item.org_code})));
    const {charts} = buildReportChart([input], {type: "grouped_bar", evidence_refs: [...refs, "M2.A", "M2.B"]});
    const rendered = presentReportCharts(charts, {
      "M1.A": firstRaw, "M1.B": secondPercent, "M2.A": firstPercent, "M2.B": secondPercent,
    });
    expect(rendered).toMatchObject([{
      type: "grouped_bar", unit: "%", source_refs: ["M1.A", "M2.A", "M1.B", "M2.B"],
      series: [
        {points: [{value: "0.35979381"}, {value: "0.35979381"}]},
        {points: [{value: "0.01895304"}, {value: "0.01895304"}]},
      ],
    }]);
  });

  it.each(["ratio", "percent", ""])("全角百分号的折线图同样遵守比例编码：%s", encoding => {
    const input = source("difference", undefined, encoding);
    input.evidence.metric_descriptors[0]!.unit = "％";
    const [first, second] = input.evidence.evidence_items;
    Object.assign(first!, {unit: "％", date: "2026-07-31"});
    Object.assign(second!, {unit: "％", org_code: "A", org_name: "A"});
    const {charts} = buildReportChart([input], {type: "line", evidence_refs: refs});
    if (!encoding) {
      expect(charts).toEqual([]);
      return;
    }
    const rendered = presentReportCharts(charts, {"M1.A": {...firstRaw, unit: "％"}, "M1.B": {...secondRaw, unit: "％"}});
    expect(rendered).toMatchObject([{
      unit: "个百分点", source_refs: refs,
      points: encoding === "ratio" ? [{value: "0.35979381"}, {value: "0.01895304"}]
        : [{value: "0.0035979381"}, {value: "0.0001895304"}],
    }]);
  });
});
