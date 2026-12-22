import { describe, expect, it } from "vitest";
import { buildReportChart } from "../src/analysis/reportCharts.js";

// 隔离执行器回执：参与排名的四条事实中，两条进入主榜，正文也可引用其余机构。
function rankingSource(position: "top" | "bottom" = "bottom") {
  const orgs = ["A", "B", "C", "D"];
  const date = "2026-08-27";
  const facts = ["M", "N"].flatMap((metric) =>
    orgs.map((org, i) => ({
      ref: `${metric}.${org}`,
      fact_id: `${metric}-${org}`,
      type: "fact",
      date,
      org_code: org,
      org_name: org,
      metric_code: metric,
      metric_name: metric,
      unit: "元",
      value: String(i),
      display: `${i}元`,
    })),
  );
  const members = orgs.map((org) => `M-${org}`);
  const ranked = position === "top" ? ["D", "C"] : ["A", "B"];
  const observations = ranked
    .map((org, i) => ({
      type: "ranking",
      step_id: "s1",
      position,
      metric: "M",
      date,
      rank: i + 1,
      org_code: org,
      fact_refs: [`M-${org}`],
      comparison_fact_refs: members,
    }))
    .reverse();
  return {
    ref: "e1",
    evidence: {
      kind: "analysis_evidence",
      status: "succeeded",
      evidence_items: facts,
      observations,
    },
  };
}

describe("排名回答的自动机构对比", () => {
  it.each(["top", "bottom"] as const)(
    "采用执行器 %s 的签发顺序，补充引用不进入主榜，普通指标仍可比较",
    (position) => {
      const result = buildReportChart([rankingSource(position)], undefined, [
        "M.B",
        "M.C",
        "M.A",
        "M.D",
        "N.D",
        "N.A",
      ]);
      expect(result.charts.map((chart) => chart.source_refs)).toEqual([
        position === "top" ? ["M.D", "M.C"] : ["M.A", "M.B"],
        ["N.D", "N.A"],
      ]);
    },
  );

  it("主榜在正文只引用一个点时不借用未引用的榜内机构或补充机构凑图", () => {
    const result = buildReportChart([rankingSource()], undefined, ["M.A", "M.C", "M.D"]);
    expect(result.charts).toEqual([]);
  });

  it("显式选择普通比较仍采用所选事实及顺序", () => {
    const refs = ["M.C", "M.A", "M.D"];
    expect(
      buildReportChart([rankingSource()], { type: "bar", evidence_refs: refs }).charts[0]
        ?.source_refs,
    ).toEqual(refs);
  });

  it("同日同指标的独立事实比较保留，即使两次查询包括相同机构", () => {
    const main = rankingSource();
    const independent = {
      ref: "e2",
      evidence: {
        ...main.evidence,
        observations: [],
        evidence_items: main.evidence.evidence_items.map((fact) => ({
          ...fact,
          ref: `other.${fact.ref}`,
        })),
      },
    };
    const charts = buildReportChart([main, independent], undefined, [
      "M.C",
      "M.B",
      "M.A",
      "other.M.C",
      "other.M.A",
    ]).charts;
    expect(charts.map((chart) => chart.source_refs)).toEqual([
      ["M.A", "M.B"],
      ["other.M.C", "other.M.A"],
    ]);
  });

  it.each([false, true])("仅作筛选范围的排名不覆盖筛选结果，独立排名子问=%s", (independent) => {
    const source = rankingSource();
    const steps = [
      { id: "s1", method: "ranking", answers: independent ? ["filter", "rank"] : ["filter"] },
      { id: "s2", method: "filter", ranking_scope_step: "s1", answers: ["filter"] },
    ];
    const input = { ...source, evidence: { ...source.evidence, plan: { steps } } };
    const refs = ["M.B", "M.A"];
    expect(buildReportChart([input], undefined, refs).charts[0]?.source_refs).toEqual(
      independent ? ["M.A", "M.B"] : refs,
    );
  });

  it("仅补充榜内取值时仍按主榜名次展示", () => {
    const source = rankingSource();
    const steps = [
      {id: "s1", method: "ranking", answers: ["q1"]},
      {id: "s2", method: "observe", ranking_scope_step: "s1", answers: ["q1"]},
    ];
    const input = {...source, evidence: {...source.evidence, plan: {steps}}};
    expect(buildReportChart([input], undefined, ["M.B", "M.A"]).charts[0]?.source_refs)
      .toEqual(["M.A", "M.B"]);
  });

  it("范围未全覆盖时按已签发序号保留同值机构，两个方向分别成榜", () => {
    const source = rankingSource();
    const facts = source.evidence.evidence_items.map((fact) => ({
      ...fact,
      value: "1",
      display: "1元",
    }));
    const top = rankingSource("top").evidence.observations.map((obs) => ({
      ...obs,
      step_id: "s2",
    }));
    const input = {
      ...source,
      evidence: {
        ...source.evidence,
        complete: false,
        evidence_items: facts,
        observations: [...source.evidence.observations, ...top],
      },
    };
    expect(
      buildReportChart([input], undefined, ["M.B", "M.C", "M.D", "M.A"]).charts.map(
        (chart) => chart.source_refs,
      ),
    ).toEqual([
      ["M.A", "M.B"],
      ["M.D", "M.C"],
    ]);
  });
});
