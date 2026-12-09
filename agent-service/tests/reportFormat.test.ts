import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { compileReportBody, selectedReportPlan } from "../src/inquiry/reportFormat.js";

const layout = {
  title: "经营对比报告",
  sections: [
    { id: "profit", title: "盈利表现", metric_codes: ["P", "R"], table: true },
    { id: "advice", title: "经营建议", metric_codes: [], table: false },
  ],
};
const plan = {
  id: "finance",
  version: "v1",
  text: "按配置输出",
  report_layout: layout,
  org_codes: ["A", "B"],
};
const sources = [
  {
    ref: "e1",
    evidence: {
      kind: "analysis_evidence",
      status: "succeeded",
      org_codes: ["A", "B", "C"],
      org_names: ["甲行", "乙行", "参考行"],
      metric_descriptors: [
        { code: "P", name: "净利润", unit: "元" },
        { code: "R", name: "比率", unit: "%", value_encoding: "unknown" },
      ],
      evidence_items: [
        {
          ref: "p-a",
          type: "fact",
          metric_code: "P",
          org_code: "A",
          date: "2026-07-31",
          value: "100",
          display: "100元",
          unit: "元",
        },
        {
          ref: "p-b",
          type: "fact",
          metric_code: "P",
          org_code: "B",
          date: "2026-06-30",
          value: "200",
          display: "200元",
          unit: "元",
        },
        {
          ref: "p-c",
          type: "fact",
          metric_code: "P",
          org_code: "C",
          date: "2026-07-31",
          value: "900",
          display: "900元",
          unit: "元",
        },
        {
          ref: "r-a",
          type: "fact",
          metric_code: "R",
          org_code: "A",
          date: "2026-07-31",
          value: "1.5",
          display: "1.5%",
          unit: "%",
        },
      ],
    },
  },
];
const report = {
  plan_id: "finance",
  overview: "总体观察。",
  sections: [
    { section_id: "profit", text: "利润情况需要结合口径判断。" },
    { section_id: "advice", text: "先核实变化来源。" },
  ],
};

function rankingEvidence() {
  const date = "2026-07-31";
  const atom = { type: "observation", judgment_kind: "ranking", ref: "rank", date, org_code: "B",
    input_refs: ["p-a", "p-b"], rank: 1, position: "top" };
  const observed = { type: "ranking", ref: "rank", date, org_code: "B", rank: 1, position: "top",
    metric: "P", fact_refs: ["fact-B"], comparison_fact_refs: ["fact-A", "fact-B"] };
  return {
    ...sources[0]!.evidence, org_codes: ["A", "B"], org_names: ["甲行", "乙行"],
    observations: [observed],
    evidence_items: [
      {...sources[0]!.evidence.evidence_items[0]!, date, fact_id: "fact-A"},
      {...sources[0]!.evidence.evidence_items[1]!, date, fact_id: "fact-B"},
      {type: "gap", ref: "gap", display: "部分机构缺少同期数据。"}, atom,
    ],
  };
}

describe("查询方案报告格式", () => {
  it("摘要涵盖方案不同主题，把同机构同日的正式变化合写，保留不同统计日", () => {
    const metrics = [
      ["profit", "净利润", "2026-07-31", "-3"],
      ["income", "营业收入", "2026-07-31", "-7"],
      ["fees", "费用", "2026-07-31", "2"],
      ["deposit", "各项存款余额", "2026-08-27", "11"],
      ["loan", "各项贷款余额", "2026-08-27", "9"],
    ] as const;
    const reportPlan = { ...plan, org_codes: ["A"], report_layout: {
      title: "经营报告", sections: [
        { id: "scale", title: "规模", metric_codes: ["deposit", "loan"], table: true },
        { id: "profit", title: "盈利", metric_codes: ["profit", "income", "fees"], table: true },
      ],
    }};
    const evidence = { ...sources[0]!.evidence,
      metric_descriptors: metrics.map(([code, label]) => ({code, name: label + "较同期",
        base_name: label, value_basis: "较同期", unit: "元", source_amount_base_code: code})),
      evidence_items: metrics.flatMap(([code, , date, value]) => [
        {ref: code, type: "fact", metric_code: code, org_code: "A", date, value, unit: "元"},
        {ref: "judgment." + code, type: "observation", judgment_kind: "comparison_direction",
          org_code: "A", date, input_refs: [code]},
      ]),
    };
    const sections = [{section_id: "scale", text: "资产转移导致增长{{deposit}}和{{loan}}。"}];
    const render = (overview: string, ended = true) => compileReportBody(
      {report: {plan_id: plan.id, overview, sections}}, reportPlan, [{evidence}], ended);
    const summary = (body: string) => body.split("## 规模")[0]!;
    const automatic = summary(render("总量增长，盈利表现需要核实。"));
    expect(automatic).not.toContain("一升一降");
    expect(automatic).toContain("2026-08-27，甲行");
    expect(automatic).toContain("2026-07-31，甲行");
    expect(automatic).toContain("各项存款余额较同期{{deposit|change}}");
    expect(automatic).toContain("净利润较同期{{profit|change}}");
    expect(automatic).toContain("2026-08-27");
    expect(automatic).toContain("2026-07-31");
    expect(automatic).not.toContain("{{loan|signed");
    const explicit = summary(render("乙行损失导致全省存贷下降{{loan}}、{{deposit}}。"));
    expect(explicit).toContain("各项贷款余额较同期{{loan|change}}");
    expect(explicit).toContain("各项存款余额较同期{{deposit|change}}");
    expect(explicit.match(/2026-08-27/g)).toHaveLength(1);
    expect(explicit).not.toMatch(/导致|乙行|全省|下降|净利润|一升一降/);
    const changedBasis = { ...evidence, metric_descriptors: evidence.metric_descriptors.map(metric =>
      metric.code === "deposit" ? {...metric, value_basis: "较年初"} : metric) };
    const onlySummary = {report: {plan_id: plan.id, overview: "{{deposit}}、{{profit}}", sections: []}};
    expect(summary(compileReportBody(onlySummary, reportPlan, [{evidence: changedBasis}]))).toContain("各项存款余额较年初{{deposit|change}}");
    for (const semantics of [{quantity_kind: "ratio"}, {source_value_encoding: "percent"}, {analysis_hint: {comparison_role: "rate"}}, {analysis_hint: {comparison: "mom"}}]) {
      const ratio = {...evidence, metric_descriptors: evidence.metric_descriptors.map(metric =>
        metric.code === "deposit" ? {...metric, ...semantics, value_policy: "source_raw_v1"} : metric)};
      const body = summary(compileReportBody(onlySummary, reportPlan, [{evidence: ratio}]));
      expect(body).not.toContain("{{deposit|change|format=money}}");
      expect(body).not.toContain("各项存款余额较同期{{deposit|change");
    }
    const wrongPeriod = {...evidence, evidence_items: evidence.evidence_items.map(atom =>
      atom.ref === "deposit" ? {...atom, comparison_role: "rate"} : atom)};
    expect(summary(compileReportBody(onlySummary, reportPlan, [{evidence: wrongPeriod}]))).not.toContain("各项存款余额较同期{{deposit|change");
    const anotherBank = { ...evidence, evidence_items: evidence.evidence_items.map(item =>
      item.ref.endsWith("profit") ? {...item, org_code: "B"} : item) };
    expect(summary(compileReportBody(onlySummary, {...reportPlan, org_codes: ["A", "B"]}, [{evidence: anotherBank}]))).toContain("2026-07-31，乙行的净利润");
    expect(render("{{loan}}、{{deposit}}")).not.toContain("资产转移");
    const scale = render("{{loan}}、{{deposit}}").split("## 规模")[1]!.split("| 指标 |")[0]!;
    expect(scale).toContain("各项存款余额较同期{{deposit|change}}");
    expect(scale).not.toMatch(/loan\||变动额分别为/);
    const mixed = {...evidence, evidence_items: evidence.evidence_items.map(atom =>
      atom.ref === "loan" ? {...atom, value: "-1"} : atom)};
    const mixedSection = compileReportBody({report: {plan_id: plan.id, overview: "", sections}},
      reportPlan, [{evidence: mixed}]).split("## 规模")[1]!;
    expect(mixedSection).toContain("各项存款余额较同期{{deposit|change}}");
    expect(mixedSection).toContain("各项贷款余额较同期{{loan|change}}");
    expect(render("{{loan}}、{{deposit}}").startsWith(render("{{loan}}、{{deposit}}", false))).toBe(true);
  });

  it("已列入表格的单值保留正式展示格式，不逐行重复；正式金额差额可以在正文中说明方向", () => {
    const evidence = { ...sources[0]!.evidence, org_codes: ["A"], org_names: ["甲行"],
      metric_descriptors: [
        { code: "P", name: "营业收入金额当日数", base_name: "营业收入金额", value_basis: "当日数", value_policy: "source_raw_v1" },
        { code: "D", name: "营业收入金额较同期", base_name: "营业收入金额", value_basis: "较同期",
          source_amount_base_code: "P", value_policy: "source_raw_v1" },
      ],
      evidence_items: [
        { ref: "current", type: "fact", metric_code: "P", org_code: "A", date: "2026-07-31", value: "123000" },
        { ref: "delta", type: "fact", metric_code: "D", org_code: "A", date: "2026-07-31", value: "-4500" },
      ],
    };
    const reportPlan = { ...plan, org_codes: ["A"], report_layout: { ...layout, sections: [
      { id: "profit", title: "盈利表现", metric_codes: ["P", "D"], table: true },
    ] } };
    const draft = { ...report, sections: [{section_id: "profit",
      text: "新产品贡献了全部增量{{current|format=money}}，收入仍大幅上升{{delta|format=money}}。"}] };
    const body = compileReportBody({ report: draft }, reportPlan, [{evidence}]);
    const section = body.split("## 盈利表现")[1]!;
    const [prose, table] = section.split("| 指标 |");
    expect(prose).not.toMatch(/新产品|上升|当日数为|current/);
    expect(prose).not.toContain("{{delta|change");
    expect(table).toContain("{{current}}");
    expect(table).toContain("{{delta}}");
    const catalog = {...evidence, metric_descriptors: evidence.metric_descriptors.map(item =>
      ({...item, unit: "万元", value_policy: "catalog_units_v1"}))};
    const currentBody = compileReportBody({report: draft}, reportPlan, [{evidence: catalog}]);
    expect(currentBody).toContain("营业收入金额较同期{{delta|change}}");
    expect(currentBody).not.toContain("format=money");
  });

  it("成员行数据不能变成全省汇总结论，带真实引用的错误方向也不能发布", () => {
    const evidence = {
      ...sources[0]!.evidence,
      evidence_items: [
        { ...sources[0]!.evidence.evidence_items[0]!, value: "-5", display: "-5元" },
        { type: "observation", judgment_kind: "comparison_direction", ref: "down", date: "2026-07-31",
          org_code: "A", input_refs: ["p-a"], display: "截至2026-07-31，净利润较同期减少。" },
      ],
    };
    const wrong = "全省汇总净利润同比改善{{e1.v1}}。";
    const negative = "甲行净利润同比增加{{e1.v1}}。";
    const candidate = { ...report, overview: wrong, sections: [{ section_id: "profit", text: negative }] };
    for (const source of [{ report: candidate }, { body: wrong + "\n\n" + negative }]) {
      for (const ended of [false, true]) {
        const rendered = compileReportBody(source, plan, [{ref: "e1", evidence}], ended);
        expect(rendered).not.toContain("全省汇总");
        expect(rendered).not.toContain("同比增加");
        expect(rendered).toContain("甲行");
        expect(rendered).toContain("{{down}}");
      }
    }
  });
  it("合法引用保留日期、带符号差额、明确建议与缺口，越范围的引用单独纠正", () => {
    const input = {report: {...report, sections: [
      {section_id: "profit", text: "甲行变化{{e1.v1}}。", recommendations: "先核实收入与费用的会计口径，再判断哪项差异值得跟进。"},
      {section_id: "advice", text: "可以先核查可取得的分项明细。"},
    ]}};
    const body = compileReportBody(input, plan, sources);
    expect(body).toContain("2026-07-31，甲行的净利润为{{p-a|signed}}");
    expect(body).toContain(input.report.sections[0]!.recommendations);
    expect(body).toContain(input.report.sections[1]!.text);
    expect(body).toContain("未取得");
    for (const ref of ["p-c", "missing", "r-a", "p-a|org=B|date=2026-07-31|metric=P"]) {
      expect(() => compileReportBody({report: {...report, overview: `仅查{{${ref}}}`}}, plan, sources)).toThrow();
    }
  });
  it("方案内允许同范围的缺口、排名和计算引用，在章节中保留各自的含义", () => {
    const source = rankingEvidence();
    const calculation = {kind: "metric_calculate", status: "succeeded", evidence_items: [
      {ref: "diff", type: "calculation", label: "差额", input_refs: ["p-a", "p-b"], value: "-100", display: "-100元"},
    ]};
    const compiled = compileReportBody({report: {...report, overview: "只分析{{e1.j1}}、{{e2.v1}}及{{gap}}。"}}, plan,
      [{ref: "e1", evidence: source}, {ref: "e2", evidence: calculation}]);
    expect(compiled).toContain("{{rank}}");
    expect(compiled).toContain("{{diff}}");
    expect(compiled).toContain("{{gap}}");
    expect(compiled).toContain("差额");
  });
  it("正式期间差额的父事实按 fact_id 核验，仅限报告主体", () => {
    const source = sources[0]!.evidence;
    const current = { ...source.evidence_items[0]!, fact_id: "current" };
    const baseline = { ...current, ref: "p-base", fact_id: "baseline", date: "2026-06-30", value: "80" };
    const peer = { ...source.evidence_items[1]!, fact_id: "peer" };
    const render = (baseId: string) => compileReportBody(
      { report: { ...report, sections: [{ section_id: "profit", text: "{{change}}" }] } },
      { ...plan, org_codes: ["A"] },
      [{ evidence: { ...source, evidence_items: [current, baseline, peer, {
        type: "calculation", ref: "change", name: "difference", date: current.date,
        org_code: "A", metric_code: "P", value: "20", unit: "元", input_fact_refs: ["current", baseId],
      }] } }],
    );
    expect(render("baseline")).toContain("{{change}}");
    expect(() => render("peer")).toThrow();
    expect(() => render("missing")).toThrow();
  });
  it("单家报告可引用该行在真实比较集合内的名次，成员原值、别行名次和伪排名不能进入主体正文", () => {
    const ranked = rankingEvidence();
    const rankedPlan = {...plan, org_codes: ["B"]};
    const compile = (overview: string, evidence = ranked) =>
      compileReportBody({report: {...report, overview}}, rankedPlan, [{ref: "e1", evidence}]);
    const body = compile("乙行在全辖排名{{e1.j1}}");
    expect(body).toContain("乙行");
    expect(body).toContain("{{rank}}");
    expect(body).not.toContain("{{p-a");
    expect(body).not.toContain("| 甲行");
    expect(() => compile("甲行余额{{p-a}}")).toThrow();
    expect(() => compileReportBody({report: {...report, overview: "{{rank}}"}}, {...plan, org_codes: ["A"]}, [{ref: "e1", evidence: ranked}])).toThrow();
    expect(() => compile("{{rank}}", {...ranked, observations: []})).toThrow();
    expect(() => compile("{{rank}}", {...ranked, observations: [{...ranked.observations[0]!, fact_refs: ["fact-A"]}]})).toThrow();
    expect(() => compile("{{rank}}", {...ranked, observations: [{...ranked.observations[0]!, comparison_fact_refs: ["fact-B"]}]})).toThrow();
  });
  it("无布局时旧正文保持原样；结构化报告不能借未执行方案生效", () => {
    expect(compileReportBody({ body: "原文\n\n表格保持" }, undefined, sources)).toBe(
      "原文\n\n表格保持",
    );
    expect(() => compileReportBody({ report }, undefined, sources)).toThrow();
  });
  it("按配置生成章节和事实表，日期分行且不扩入参考机构", () => {
    const body = compileReportBody({ report }, plan, sources);
    expect(body).toContain("# 经营对比报告\n\n## 经营摘要");
    expect(body).toContain("| 指标 | 统计日期 | 甲行 | 乙行 |");
    expect(body).toContain("| 净利润 | 2026-07-31 | {{p-a}} | 未取得 |");
    expect(body).toContain("| 净利润 | 2026-06-30 | 未取得 | {{p-b}} |");
    expect(body).toContain("口径待确认");
    expect(body).not.toContain("{{r-a}}");
    expect(body).not.toContain("参考行");
    expect(body).not.toContain("{{p-c}}");
    expect(body.indexOf("## 盈利表现")).toBeLessThan(body.indexOf("## 经营建议"));
  });
  it("已执行方案的旧正文按配置还原，保留可执行的核查建议；未知栏目给出可改正的错误", () => {
    const original = "# 原报告\n\n用户原段落。\n\n## 自有栏目\n\n继续说明。";
    expect(() => compileReportBody({body: original}, plan, sources)).toThrow("方案章节");
    const advice = "核对管理费用和服务收入的构成，再分别向计财、业务部门调取明细。";
    const body = compileReportBody({body: `## 盈利表现\n甲行利润{{p-a}}。\n\n## 经营建议\n${advice}`}, plan, sources);
    expect(body).toContain(advice);
    expect(body).toContain("{{p-a}}");
  });
  it("当前用户回合才接受实际执行的布局快照", () => {
    const user = { role: "user", content: "报告", timestamp: 1 } as AgentMessage;
    const receipt = {
      role: "toolResult",
      toolName: "topic_query",
      toolCallId: "t",
      timestamp: 2,
      content: [],
      isError: false,
      details: { topic_execution: { completed: true, report_plan: plan } },
    } as AgentMessage;
    expect(selectedReportPlan([user, receipt])).toEqual(plan);
    expect(selectedReportPlan([user, receipt, user])).toBeUndefined();
  });
  it("同节未稳定前不插表；后续节出现后输出前节完整表，最终正文一致", () => {
    const first = compileReportBody(
      { report: { ...report, sections: [report.sections[0]!] } },
      plan,
      sources,
      false,
    );
    expect(first).not.toContain("| 指标 |");
    const next = compileReportBody({ report }, plan, sources, false);
    const final = compileReportBody({ report }, plan, sources, true);
    expect(next).toContain("{{p-a}}");
    expect(final.startsWith(next)).toBe(true);
  });
  it("摘要和章节的引用补齐后才发布，后续分片只追加已定稿的内容", () => {
    const overview = "重点关注乙行 {{p-b}}";
    const profit = { section_id: "profit", text: "关注甲行 {{p-a}}", recommendations: "核实明细。" };
    const advice = { section_id: "advice", text: "核查口径。" };
    const partial = (fields: object) => compileReportBody({ report: { plan_id: plan.id, ...fields } }, plan, sources, false);
    expect(partial({ overview: "重点关注乙行 {{p-" })).toBe("");
    // JSON 字段可以换序，sections 先到不能说明 overview 已写完。
    expect(partial({ sections: [profit, advice], overview: "重点关注乙行" })).toBe("");
    const summary = partial({ overview, sections: [] });
    expect(summary).toContain("乙行的净利润为{{p-b|signed}}");
    expect(summary).not.toContain("甲行");
    for (const text of ["", "关注", "关注甲行 {{p-", profit.text]) {
      expect(partial({ overview, sections: [{ ...profit, text }] })).toBe(summary);
    }
    const firstSection = partial({ overview, sections: [profit, { section_id: "advice" }] });
    expect(firstSection.startsWith(summary)).toBe(true);
    expect(firstSection).toContain("核实明细。");
    expect(firstSection).toContain("| 净利润 |");
    expect(firstSection).not.toContain("## 经营建议");
    expect(partial({ overview, sections: [profit, advice] })).toBe(firstSection);
    const final = compileReportBody({ report: { plan_id: plan.id, overview, sections: [profit, advice] } }, plan, sources);
    expect(final.startsWith(firstSection)).toBe(true);
    expect(final).toContain("核查口径。");
  });
  it("建议可保留业务文字与主体事实引用，不能引入排名样本中另一家银行的原值", () => {
    const bank = { ...plan, org_codes: ["B"] };
    const data = [{ ref: "e1", evidence: rankingEvidence() }];
    const write = (section: object) =>
      compileReportBody({ report: { ...report, sections: [section] } }, bank, data);
    for (const ref of ["{{p-a}}", "{{p-b|org=A|date=2026-07-31|metric=P}}"]) {
      expect(() => write({ section_id: "profit", text: "", recommendations: "核查利润" + ref })).toThrow();
      expect(() => write({ section_id: "advice", text: "核查利润" + ref })).toThrow();
    }
    expect(write({ section_id: "advice", text: "优先核查利润 {{p-b}}。" })).toContain("优先核查利润 {{p-b}}。");
  });
  it("表格展示预算只省略完整行，保留模型最后的建议且不将省略说成缺数", () => {
    const manyFacts = Array.from({ length: 240 }, (_, index) => ({
      ref: `fact-${index}`,
      type: "fact",
      metric_code: "P",
      org_code: "A",
      date: new Date(Date.UTC(2026, 0, index + 1)).toISOString().slice(0, 10),
      value: "100",
      unit: "元",
    }));
    const longSource = [{ evidence: { ...sources[0]!.evidence, evidence_items: manyFacts } }];
    const longPlan = {
      ...plan,
      report_layout: {
        ...layout,
        sections: [
          { id: "profit", title: "盈利表现", metric_codes: ["P"], table: true },
          layout.sections[1]!,
        ],
      },
    };
    const body = compileReportBody({ report }, longPlan, longSource);
    expect(body).toContain("其余见数据明细");
    expect(body).not.toContain("本次尚未取得");
    expect(body.endsWith("先核实变化来源。")).toBe(true);
    expect(body.length).toBeLessThanOrEqual(32000);
  });
});
