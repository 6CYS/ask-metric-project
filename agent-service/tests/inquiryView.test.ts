import {describe, expect, it} from "vitest";
import type {AgentMessage} from "@earendil-works/pi-agent-core";
import {inquiryCatalogView, inquiryEvidenceView, projectInquiryMessages} from "../src/inquiry/view.js";
import {readKnowledgePlan} from "../src/inquiry/topics/knowledge.js";
import {topicEvidenceView} from "../src/inquiry/topics/view.js";

const fact = (ref: string, metric: string, org: string, display: string) => ({ref, type: "fact", fact_id: `fact:${ref}`,
  step_ids: ["s1"], metric_code: metric, metric_name: metric === "M1" ? "测试金额" : "测试比率", org_code: org,
  org_name: `机构${org}`, date: "2026-07-31", value: "123456789.0123", display, unit: metric === "M1" ? "元" : "%"});
function evidence(): Record<string, unknown> {
  return {kind: "analysis_evidence", status: "succeeded", run_ref: "run-1", scope_id: "scope-1", frame_id: "frame-1",
    actual_dates: ["2026-07-31"], org_codes: ["A", "B"], org_names: ["机构A", "机构B"], complete: false,
    metric_descriptors: [{code: "M1", name: "测试金额", unit: "元", value_basis: "当日数", description: "金额定义"},
      {code: "M2", name: "测试比率", unit: "%", value_encoding: null}],
    evidence_items: [fact("r.f1", "M1", "A", "1.23亿元"), {...fact("r.f2", "M2", "A", "原始值0.987654321"), value: "0.987654321"},
      fact("r.f3", "M1", "B", "2.34亿元")],
    gaps: [{metric_code: "M3", reason: "未取得观测值"}], limitations: ["定义尚不完整"],
    requirement_dispositions: [{id: "q1", question: "收益如何", status: "partial", step_ids: ["s1"]}],
    rows: [{private_internal: true}], binding_map: {k1: "huge-binding"}, candidate_map: [{internal: true}]};
}
const view = (value: Record<string, unknown>, ref = "e1") => inquiryEvidenceView(value, ref) as {
  recovery?: string[];
  query_execution: {coverage_checks?: ExecutionProjection; tasks?: ExecutionProjection};
  organizations: Record<string, string>; tables: Array<{metric_code: string; date: string; unit: string; columns: string[]; rows: string[][]}>;
  unavailable_metrics: Array<{metric_code: string; reason: string; row_count: number; data_notice: string}>;
  findings: Array<{ref: string; input_refs: string[]}>; calculations: Array<{ref: string; input_refs: string[]; calculation: unknown}>;
};
interface ExecutionTable {columns: string[]; rows: unknown[][]}
type ExecutionProjection = Array<ExecutionTable | Record<string, unknown>>;
function executionRows(tables: ExecutionProjection | undefined): Record<string, unknown>[] {
  return (tables ?? []).flatMap(entry => {
    const table = entry as ExecutionTable;
    if (!Array.isArray(table.columns) || !Array.isArray(table.rows)) return [{...entry}];
    return table.rows.map(row => {
      const result: Record<string, unknown> = {}, request: Record<string, unknown> = {};
      table.columns.forEach((column, index) => {
        if (column.startsWith("request.")) request[column.slice("request.".length)] = row[index];
        else result[column] = row[index];
      });
      if (Object.keys(request).length) result.request = request;
      return result;
    });
  });
}
const tool = (body: unknown, details: unknown, toolName = "resolve_business_turn"): AgentMessage => ({role: "toolResult",
  toolName, toolCallId: "call-1", timestamp: 0, isError: false, content: [{type: "text", text: JSON.stringify(body)}], details});

const loanTopic = readKnowledgePlan({
  version: "b".repeat(64),
  entry: { id: "loan", title: "贷款质量", text: "分析贷款质量", enabled: true, batch_query_enabled: true,
    metric_codes: ["ORG_PRVSN_CVR_RT", "ORG_PRVSN_CVR_RT_CMP_SAMEPRD", "ORG_BAD_RT_CMP_SAMEPRD", "ORG_BAD_LOAN_BAL_CMP_SAMEPRD"] },
}, "loan");

describe("调查模型紧凑证据视图", () => {
  it("同级分项只给出已绑定且有本批父项事实的补查入口", () => {
    const candidates = [{code: "L", binding_ref: "k5"}, {code: "R", binding_ref: "k6"}];
    const source = {...evidence(), candidate_map: candidates,
      followup_metrics: [...candidates, {code: "unbound", binding_ref: "private"}].map(item =>
        ({...item, comparison_period: "mom", comparison_parent_code: "M1"}))};
    const result = inquiryEvidenceView(source, "e3");
    expect(result).toMatchObject({followup_metrics: candidates.map(item =>
      ({...item, comparison_parent_code: "M1", comparison_period: "mom"}))});
    expect(JSON.stringify(result)).not.toContain("private");
    expect(inquiryEvidenceView({...source, evidence_items: []}, "e3")).not.toHaveProperty("followup_metrics");
    expect(inquiryEvidenceView(source, "e3", new Set(["M2"]))).not.toHaveProperty("followup_metrics");
  });

  it("取值的直属核查对象只随可见父事实和同批短引用交付，专题不扩大范围", () => {
    const source = {...evidence(),
      metric_descriptors: [{code: "M1", unit: "元"}, {code: "M2", unit: "%", value_encoding: "ratio"}],
      binding_map: {k4: "signed-left", k5: "signed-right"},
      candidate_map: [{code: "L", binding_ref: "k4"}, {code: "R", binding_ref: "k5"}],
      followup_metrics: [{code: "L", binding_ref: "signed-left", navigation_parent_code: "M1"},
        {code: "R", binding_ref: "signed-right", navigation_parent_code: "M2"}]};
    const first = {code: "L", binding_ref: "k4", navigation_parent_code: "M1", usage: "navigation_only"};
    const topic = {...loanTopic, metric_codes: ["M1"]};
    expect(inquiryEvidenceView(source, "e1")).toMatchObject({followup_metrics: [
      first, {code: "R", binding_ref: "k5", navigation_parent_code: "M2", usage: "navigation_only"}]});
    const projected = topicEvidenceView(source, "e1", topic);
    expect(projected).toMatchObject({followup_metrics: [first]});
    expect(JSON.stringify(projected)).not.toContain("signed-left");
    expect(inquiryEvidenceView({...source, evidence_items: []}, "e1")).not.toHaveProperty("followup_metrics");
    expect(inquiryEvidenceView({...source, evidence_items: [{...fact("r.a", "M1", "A", ""), value: null}]}, "e1"))
      .not.toHaveProperty("followup_metrics");
    for (const binding_map of [{}, {k4: "signed-right"}]) {
      expect(topicEvidenceView({...source, binding_map}, "e1", topic)).not.toHaveProperty("followup_metrics");
    }
  });

  it("筛选回执的默认位置和条数不作为已执行排名展示", () => {
    const step = {method: "filter", position: "top", top_n: 10};
    const result = view({...evidence(), plan: {steps: [step]}});
    expect(result).toHaveProperty("plan.steps", [{method: "filter"}]);
    expect(result.recovery?.join("")).toContain("未核实名次");
    expect(step.top_n).toBe(10);
    const ranked = {method: "ranking", position: "bottom", top_n: 3};
    expect(view({...evidence(), plan: {steps: [ranked, step]}}))
      .toHaveProperty("plan.steps", [ranked, {method: "filter"}]);
  });
  it("接收管理员保存的七组有向比较，并拒绝同向重复与超额", () => {
    const pairs = [["B","A"],["C","D"],["D","C"],["C","B"],["D","A"],["A","D"],["A","B"]];
    const read = (selected: string[][]) => readKnowledgePlan({version: "a".repeat(64), entry: {
      id: "plan", title: "比较组", text: "组合分析", enabled: true, batch_query_enabled: true,
      metric_codes: ["A", "B", "C", "D"], query_policy: {date_policy: "per_metric_latest",
        core_metric_codes: [], rank_metric_codes: [], compare_pairs: selected},
    }}, "plan");
    expect(read(pairs).compare_pairs).toEqual(pairs);
    expect(() => read([pairs[0]!, pairs[0]!])).toThrow();
    expect(() => read([...pairs, ["A","C"]])).toThrow();
  });

  it("同日反向变动按方案首项与次项统计完整机构范围，更换或移除比较组立即生效", () => {
    const orgs = Array.from({length: 23}, (_, i) => String(i));
    const codes = ["LEFT", "RIGHT", "SPOT", "OTHER_PERIOD", "OTHER_DATE"];
    const metrics = codes.map(code => ({code, name: code + "指标", unit: "元",
      value_basis: code === "SPOT" ? "当日数" : code === "OTHER_PERIOD" ? "较上月" : "较同期"}));
    const facts = metrics.flatMap(({code, name}, i) => orgs.map((org, j) => {
      const negative = i === 0 ? j === 22 : j !== 22;
      const value = negative ? "-1" : "1";
      return {...fact(code + org, code, org, value), metric_name: name, unit: "元", value,
        date: code === "OTHER_DATE" ? "2026-08-27" : "2026-07-31"};
    }));
    const produce = (pairs: [string, string][], rows = facts) => topicEvidenceView({
      ...evidence(), org_codes: orgs, metric_descriptors: metrics, evidence_items: rows,
    }, "e1", {...loanTopic, metric_codes: codes, rank_metric_codes: ["LEFT"], compare_pairs: pairs});
    for (const pairs of [[], [["LEFT", "SPOT"]], [["LEFT", "OTHER_DATE"]], [["LEFT", "OTHER_PERIOD"]]] as [string, string][][])
      expect(produce(pairs).global_patterns).toEqual([]);
    const current = produce([["LEFT", "RIGHT"]]);
    expect(current.global_patterns).toMatchObject([{date: "2026-07-31", period: "同比", left_metric_code: "LEFT",
      right_metric_code: "RIGHT", covered_orgs: 23, matching_orgs: 1, complete_scope: true,
      condition: expect.stringContaining("LEFT指标")}]);
    expect(current.global_patterns).toMatchObject([{condition: expect.stringContaining("RIGHT指标")}]);
    const duplicate = {...facts[22]!, ref: "repeat-left-22"};
    expect(produce([["LEFT", "RIGHT"]], [...facts, duplicate]).global_patterns)
      .toMatchObject([{covered_orgs: 23, matching_orgs: 1, complete_scope: true}]);
    expect(produce([["LEFT", "RIGHT"]], [...facts, {...duplicate, value: "1"}]).global_patterns)
      .toMatchObject([{covered_orgs: 22, matching_orgs: 0, complete_scope: false}]);
    expect(produce([["RIGHT", "LEFT"]]).global_patterns).toMatchObject([{matching_orgs: 22}]);
    expect(produce([["LEFT", "SPOT"]]).comparisons).toEqual([]);
  });

  it.each([false, true])("比例编码未知时正式差额仍保留方向，增幅和当期原值不能充当差额（历史=%s）", legacy => {
    const policy = legacy ? {value_policy: "source_raw_v1", unit: null} : {unit: "%"};
    const metrics = [
      {code: "ORG_PRVSN_CVR_RT", value_basis: "当日数", ...(legacy ? {source_value_encoding: "ratio"} : {value_encoding: "ratio"})},
      {code: "ORG_PRVSN_CVR_RT_CMP_SAMEPRD", value_basis: "较同期", source_metric_code: "ORG_PRVSN_CVR_RT"},
      {code: "ORG_BAD_RT_CMP_SAMEPRD", value_basis: "较同期增幅", analysis_hint: {comparison: "yoy", comparison_role: "rate"}},
      {code: "ORG_BAD_LOAN_BAL_CMP_SAMEPRD"},
    ].map(metric => ({...metric, ...policy}));
    const values = ["1.6797", "-0.0994000000", "-0.03", "-0.2"];
    const facts = metrics.map(({code}, i) => ({...fact(`r.f${i + 1}`, code, "A", values[i]!), ...policy,
      value: values[i], date: i < 2 ? "2026-07-31" : "2026-08-27"}));
    const findings = [1, 2, 3].map(i => ({
      ref: `r.j${i}`, judgment_kind: "comparison_direction", type: "observation", input_refs: [facts[i]!.ref],
      display: ["", "拨备覆盖比率较同期减少。", "增幅方向。", "无比较口径。"][i],
    }));
    const source = {...evidence(), org_codes: ["A"], actual_dates: ["2026-07-31", "2026-08-27"],
      metric_descriptors: metrics, evidence_items: [...facts, ...findings]};
    const direct = view(source), projected = topicEvidenceView(source, "e1", loanTopic);
    expect(direct.findings.map(f => f.ref)).toEqual(["e1.j1"]);
    expect(projected).toMatchObject({findings: [{ref: "e1.j1", display: "拨备覆盖比率较同期减少。"}]});
    if (legacy) {
      expect(direct.tables[1]).toMatchObject({reference_usage: "direction_only", rows: [["e1.v2", "A", "-0.0994000000"]]});
      expect(projected).toMatchObject({profiles: [{periods: [
        {date: "2026-07-31", facts: {ORG_PRVSN_CVR_RT_CMP_SAMEPRD: {direction: "减少", expression: "较同期{{e1.v2|direction}}"}}},
        {date: "2026-08-27", facts: {ORG_BAD_RT_CMP_SAMEPRD: {value: "-0.03"}, ORG_BAD_LOAN_BAL_CMP_SAMEPRD: {value: "-0.2"}}},
      ]}]});
      expect(projected).not.toHaveProperty("profiles.0.periods.1.facts.ORG_BAD_RT_CMP_SAMEPRD.direction");
      expect(projected).not.toHaveProperty("profiles.0.periods.1.facts.ORG_BAD_LOAN_BAL_CMP_SAMEPRD.direction");
    } else {
      expect(direct.unavailable_metrics[0]).toMatchObject({reference_usage: "direction_only", date: "2026-07-31",
        reason: "unknown_percentage_encoding", direction_refs: [{ref: "e1.v2", org_code: "A"}]});
      expect(direct.unavailable_metrics[1]).not.toHaveProperty("direction_refs");
    }
  });

  it("旧目录把较同期用作基期时，正式增幅指标仍须单独核实编码", () => {
    const code = "ORG_PRVSN_CVR_RT_CMP_SAMEPRD";
    const metric = {code, name: "拨备覆盖比率较同期增幅", value_basis: "较同期", value_policy: "source_raw_v1"};
    const source = {...evidence(), org_codes: ["A"], metric_descriptors: [metric], evidence_items: [
      {...fact("r.f1", code, "A", "-0.0994"), unit: null, value: "-0.0994", value_policy: metric.value_policy},
      {ref: "r.j1", type: "observation", judgment_kind: "comparison_direction", input_refs: ["r.f1"]},
    ]};
    expect(view(source)).toMatchObject({tables: [{reference_usage: "value_only"}], findings: []});
    const renamed = {...source, metric_descriptors: [{...metric, name: "比较值"}]};
    expect(view(renamed)).toMatchObject({tables: [{reference_usage: "value_only"}], findings: []});
    const projected = topicEvidenceView(source, "e1", loanTopic);
    expect(projected).not.toHaveProperty("profiles.0.periods.0.facts.ORG_PRVSN_CVR_RT_CMP_SAMEPRD.direction");
    const current = {...source, metric_descriptors: [{code, value_basis: "当日数", unit: "%", value_encoding: "ratio"}],
      evidence_items: [{...fact("r.f1", code, "A", "1.2%"), value: "0.012"}]};
    expect(topicEvidenceView(current, "e1", loanTopic)).not.toHaveProperty("profiles.0.periods.0.facts.ORG_PRVSN_CVR_RT_CMP_SAMEPRD.direction");
  });

  it.each(["ratio", "percent"])("有正式基础比例（%s）仍须单独核实比较值的编码", encoding => {
    const metrics = [
      {code: "ORG_PRVSN_CVR_RT", value_basis: "当日数", source_value_encoding: encoding},
      {code: "ORG_PRVSN_CVR_RT_CMP_SAMEPRD", value_basis: "较同期", source_metric_code: "ORG_PRVSN_CVR_RT"},
      {code: "ORG_BAD_RT_CMP_SAMEPRD", value_basis: "较同期", source_value_encoding: encoding},
      {code: "ORG_BAD_LOAN_BAL_CMP_SAMEPRD", value_basis: "较同期", source_amount_base_code: "ORG_BAD_LOAN_BAL"},
    ].map(metric => ({...metric, value_policy: "source_raw_v1"}));
    const values = ["1.6797000000", "-0.0994000000", "0.0001895304", "165836250.0000000000"];
    const facts = metrics.map(({code}, i) => ({...fact(`r.f${i + 1}`, code, "A", values[i]!),
      unit: null, value: values[i], value_policy: "source_raw_v1"}));
    const findings = [
      {ref: "r.j1", judgment_kind: "comparison_direction", input_refs: ["r.f2"]},
      {ref: "r.j2", judgment_kind: "baseline_divergence", input_refs: ["r.f2", "r.f3"]},
      {ref: "r.j3", judgment_kind: "comparison_direction", input_refs: ["r.f3"], display: "不良贷款比率较同期增加。"},
      {ref: "r.j4", judgment_kind: "comparison_direction", input_refs: ["r.f4"]},
    ].map(finding => ({...finding, type: "observation"}));
    const source = {...evidence(), org_codes: ["A"], metric_descriptors: metrics, evidence_items: [...facts, ...findings]};
    const result = view(source);
    expect(result.tables[1]).toMatchObject({reference_usage: "direction_only", interpretation: expect.stringContaining("编码"),
      rows: [["e1.v2", "A", "-0.0994000000"]]});
    expect(result.tables.slice(2)).toMatchObject([{reference_usage: "change_or_value"}, {reference_usage: "change_or_value"}]);
    expect(result.findings.map(item => item.ref)).toEqual(["e1.j1", "e1.j2", "e1.j3", "e1.j4"]);
    const projected = topicEvidenceView(source, "e1", loanTopic);
    expect(projected).toHaveProperty("findings.2.display", "不良贷款比率较同期增加。");
    expect(projected).toMatchObject({profiles: [{periods: [{facts: {
      ORG_PRVSN_CVR_RT_CMP_SAMEPRD: {ref: "e1.v2", value: "-0.0994000000", direction: "减少", expression: "较同期{{e1.v2|direction}}"},
      ORG_BAD_RT_CMP_SAMEPRD: {ref: "e1.v3", direction: "增加"},
      ORG_BAD_LOAN_BAL_CMP_SAMEPRD: {ref: "e1.v4", direction: "增加", expression: "较同期{{e1.v4|change}}"},
    }}]}], metric_dictionary: {
      ORG_PRVSN_CVR_RT_CMP_SAMEPRD: {reference_usage: "direction_only", interpretation: expect.stringContaining("编码")},
      ORG_BAD_LOAN_BAL_CMP_SAMEPRD: {reference_usage: "change_or_value"},
    }});
  });

  it("金额差额依据正式口径展示方向，编码未明的原值比例只展示源值", () => {
    const amount = {code: "ORG_BAD_LOAN_BAL_CMP_SAMEPRD", unit: "元", value_basis: "较同期"};
    const rate = {code: "ORG_PRVSN_CVR_RT_CMP_SAMEPRD", value_basis: "较同期增幅", value_policy: "source_raw_v1",
      analysis_hint: {comparison: "yoy", comparison_role: "rate"}};
    const source = {...evidence(), org_codes: ["A"], metric_descriptors: [amount, rate], evidence_items: [
      {...fact("r.f1", amount.code, "A", "10元"), value: "10", unit: "元"},
      {...fact("r.f2", rate.code, "A", "-0.06"), value: "-0.06", unit: null, value_policy: "source_raw_v1"},
    ]};
    const projected = topicEvidenceView(source, "e1", loanTopic);
    expect(projected).toHaveProperty("profiles.0.periods.0.facts.ORG_BAD_LOAN_BAL_CMP_SAMEPRD.direction", "增加");
    expect(projected).not.toHaveProperty("profiles.0.periods.0.facts.ORG_PRVSN_CVR_RT_CMP_SAMEPRD.direction");
  });

  it("执行事实保留原请求集合、分页和失败，不由日期并集推断逐机构完整", () => {
    const source = evidence();
    const request = {dimension: "dates", metric_codes: ["M1"], org_codes: ["A", "B"], match: "any",
      start: "2026-01-01", end: "2026-11-04", page: 1, page_size: 1};
    const checks = [{request, scope: "any", date_count: 1, dates: ["2026-07-31"], has_more: false},
      {...request, request, date_count: 2, dates: ["2026-07-31"], has_more: true, gaps: ["扫描预算已用尽"]}];
    source.coverage_checks = checks;
    source.tasks = [{task_id: "t1", status: "failed", request: {metric_codes: ["M1"], org_codes: ["A", "B"],
      time: {start: "2026-07-31", end: "2026-07-31"}, selection: "exact", conversation_id: "private-session",
      calculation_context: {scope_id: "private-scope", user_question: "private-question"}}, truncated: true, error_code: "FAILED"}];
    const result = view(source);
    expect(executionRows(result.query_execution.coverage_checks)).toEqual(checks.map(check => ({request: check.request,
      ...(check.scope ? {scope: check.scope} : {}), date_count: check.date_count, dates: check.dates,
      has_more: check.has_more, ...("gaps" in check ? {gaps: check.gaps} : {})})));
    expect(executionRows(result.query_execution.tasks)[0]).toEqual({task_id: "t1", status: "failed", request: {
      metric_codes: ["M1"], org_codes: ["A", "B"], time: {start: "2026-07-31", end: "2026-07-31"}, selection: "exact"},
      truncated: true, error_code: "FAILED"});
    expect(JSON.stringify(result)).not.toMatch(/private-session|private-scope|private-question|scan_complete/);
    expect(view(evidence())).not.toHaveProperty("query_execution.coverage_checks");
  });

  it("覆盖检查共享表头，缺字段、null、空请求与未执行状态不互相替代", () => {
    const checks = [...Array.from({length: 20}, (_, index) => ({request: {metric_codes: [`M${index}`], org_codes: ["A"],
      start: "2026-01-01", end: "2026-01-31"}, date_count: 0, earliest: null, latest: null, dates: [], has_more: false})),
      {request: {}, dates: []}, {request: null, has_more: null}, {}];
    const tasks = [{task_id: "t1", status: "succeeded"},
      {task_id: "t2", status: "failed", request: null, truncated: null, error_code: "TIMEOUT"}];
    const source = {...evidence(), coverage_checks: checks, tasks};
    const original = structuredClone(source), result = view(source);
    expect(result.query_execution.coverage_checks?.[0]).toHaveProperty("columns", expect.arrayContaining(["request.metric_codes"]));
    expect(result.query_execution.coverage_checks?.[0]?.rows).toHaveLength(20);
    expect(executionRows(result.query_execution.coverage_checks)).toEqual(checks);
    expect(executionRows(result.query_execution.tasks)).toEqual(tasks);
    expect(source).toEqual(original);
    expect(view({...evidence(), coverage_checks: [], tasks: []}).query_execution).toMatchObject({coverage_checks: [], tasks: []});
    expect(JSON.stringify(result.query_execution)).not.toContain("scan_complete");
  });

  it("单行执行事实无需重复表头时保留原对象，紧凑投影不扩大正文", () => {
    const checks = [{request: {metric_codes: ["M1"], org_codes: ["A"]}, dates: [], has_more: false}];
    const tasks = [{task_id: "t1", status: "succeeded", truncated: false, error_code: null}];
    const result = view({...evidence(), coverage_checks: checks, tasks});
    expect(result.query_execution).toMatchObject({coverage_checks: checks, tasks});
  });

  it("取数视图保留源指标、基础名称和审核依据，未知比率仍不可引用", () => {
    const source = evidence();
    source.metric_descriptors = [
      {code: "M1", name: "测试金额", unit: "元", source_metric_code: "BASE1", base_name: "测试金额",
        value_basis: "当日数", semantic_source: "正式指标目录", semantic_status: "catalog_only",
        binding_ref: "private-signature", metadata_version: "private-version"},
      {code: "M2", name: "测试比率", unit: "%", value_encoding: null, source_metric_code: "BASE1",
        base_name: "测试金额", value_basis: "较同期增幅", semantic_source: "正式指标目录", semantic_status: "catalog_only"},
    ];
    const before = structuredClone(source), result = view(source);
    expect(result.tables).toMatchObject([{metric_code: "M1", source_metric_code: "BASE1", base_name: "测试金额",
      basis: "当日数", semantic_source: "正式指标目录", semantic_status: "catalog_only"}]);
    expect(result.unavailable_metrics).toMatchObject([{metric_code: "M2", source_metric_code: "BASE1", base_name: "测试金额",
      basis: "较同期增幅", semantic_source: "正式指标目录", semantic_status: "catalog_only", reason: "unknown_percentage_encoding"}]);
    expect(JSON.stringify(result)).not.toMatch(/private-signature|private-version|0\.987654321|e1\.v2/);
    expect(source).toEqual(before);
  });
  it("旧证据没有来源结构时保留已有口径，不按名称生成新元数据", () => {
    const result = view(evidence());
    expect(result.tables[0]).toMatchObject({metric_code: "M1", basis: "当日数"});
    for (const key of ["source_metric_code", "base_name", "semantic_source", "semantic_status"]) {
      expect(result.tables[0]).not.toHaveProperty(key);
    }
  });
  it("百分比编码未知仍明确查询已有数据，不给出可引用的百分比或猜测编码", () => {
    const source = {...evidence(), row_count: 1, complete: true, gaps: [],
      org_codes: ["FR001"], org_names: ["江苏江南农村商业银行总行"],
      metric_descriptors: [{code: "ORG_VRS_DEPT_BAL_CMP_SAMEPRD_INCRRNG", name: "各项存款余额较同期增幅",
        unit: "%", value_encoding: null}],
      evidence_items: [{ref: "rate.f1", type: "fact", fact_id: "fact:rate", step_ids: ["s1"],
        metric_code: "ORG_VRS_DEPT_BAL_CMP_SAMEPRD_INCRRNG", metric_name: "各项存款余额较同期增幅",
        org_code: "FR001", org_name: "江苏江南农村商业银行总行", date: "2026-08-27", unit: "%",
        value: "0.0436530066", display: "原始值 0.0436530066（目录单位%，数值编码待确认）"}]};
    const before = structuredClone(source), result = view(source);
    expect(result.unavailable_metrics).toMatchObject([{metric_code: "ORG_VRS_DEPT_BAL_CMP_SAMEPRD_INCRRNG",
      date: "2026-08-27", org_codes: ["FR001"], row_count: 1, reason: "unknown_percentage_encoding",
      data_status: "present"}]);
    expect(result.unavailable_metrics[0]?.data_notice).toContain("已取得数值");
    expect(result).toMatchObject({row_count: 1, gaps: [], result_completeness: "complete", query_execution: {status: "unknown"}});
    expect(result.tables).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/0\.0436530066|4\.37|e1\.v1/);
    expect(source).toEqual(before);
  });
  it("同一指标的已有数值和真正缺值分别标识，零值仍属于已有数据", () => {
    const source = evidence();
    source.evidence_items = [{...fact("r.f1", "M2", "A", "编码待确认"), value: "0"},
      {...fact("r.f2", "M2", "B", "暂无"), value: null}];
    const result = view(source);
    expect(result.unavailable_metrics).toMatchObject([
      {metric_code: "M2", reason: "unknown_percentage_encoding", data_status: "present", row_count: 1, org_codes: ["A"]},
      {metric_code: "M2", reason: "unknown_percentage_encoding", data_status: "missing", row_count: 1, org_codes: ["B"]},
    ]);
    expect(result.unavailable_metrics[1]?.data_notice).toContain("未取得");
    expect(result.tables).toEqual([]);
  });
  it("缺少可用展示格式不等于源值缺失", () => {
    const source = evidence();
    source.evidence_items = [{...fact("r.f1", "M1", "A", ""), value: "123"},
      {...fact("r.f2", "M1", "B", "暂无"), value: null}];
    expect(view(source).unavailable_metrics).toMatchObject([
      {reason: "missing_value", data_status: "present", org_codes: ["A"]},
      {reason: "missing_value", data_status: "missing", org_codes: ["B"]},
    ]);
  });
  it("口径待确认、真正缺值及展示失败分别给出恢复方向，保留可用事实", () => {
    const source = evidence();
    source.evidence_items = [fact("r.f1", "M1", "A", "1亿元"),
      {...fact("r.f2", "M2", "A", "编码待确认"), value: "0.02"},
      {...fact("r.f3", "M1", "B", "暂无"), value: null},
      {...fact("r.f4", "M1", "A", ""), value: "123"}];
    const before = structuredClone(source), result = view(source);
    expect(result.tables.flatMap(table => table.rows)).toEqual([["e1.v1", "A", "1亿元"]]);
    const [definition, missing, display] = result.recovery ?? [];
    expect(definition).toContain("正式指标的百分比编码");
    expect(definition).toContain("重复查询同一数值");
    expect(missing).toContain("本次机构、指标和期间");
    expect(display).toContain("格式或展示");
    expect(display).not.toBe(missing);
    expect(source).toEqual(before);
  });
  it("空查询说明已查范围的缺口，不能当成服务失败或自动更换期间", () => {
    const result = view({...evidence(), row_count: 0, evidence_items: [], tasks: [{status: "succeeded"}],
      requested_start: "2026-01-01", requested_end: "2026-11-04", date_selection: "range"});
    expect(result).toMatchObject({status: "succeeded", row_count: 0,
      requested_start: "2026-01-01", requested_end: "2026-11-04", tables: []});
    expect(result.recovery?.[0]).toContain("本次已查范围");
    expect(result.recovery?.[0]).toContain("更换用户指定的期间");
    expect(inquiryEvidenceView({...evidence(), status: "failed", row_count: 0}, "e1"))
      .not.toHaveProperty("recovery");
  });
  it("指定日查无可用值时投影可引用的正式缺口，未完成或冲突的回执不提供该引用", () => {
    const reason = "本次查询的日期没有可用数据。";
    const source = {...evidence(), date_selection: "exact", row_count: 0, gaps: [reason],
      data_availability: {status: "no_values"}, tasks: [{status: "succeeded"}],
      evidence_items: [{type: "gap", display: reason, ref: "run.g1"}]};
    expect(view(source, "e2")).toMatchObject({
      query_execution: {gaps: [{gap_ref: "e2.v1", display: reason}]},
    });
    for (const changes of [
      {tasks: [{status: "failed"}]}, {has_fact_conflicts: true}, {date_selection: "latest_common"},
      {data_availability: {status: "unknown"}}, {gaps: ["尚未核实"]}, {row_count: 1},
    ]) expect(view({...source, ...changes}, "e2")).not.toHaveProperty("query_execution.gaps");
  });
  it("最近共同日的正式缺口可直接引用，未核实的部分仍保留原处置", () => {
    const reason = "所查范围内没有共同统计日。";
    const source = {...evidence(), date_selection: "latest_common", row_count: 0,
      evidence_items: [{type: "gap", display: reason, ref: "run.g1"}]};
    const gap = {id: "q1", status: "gap", reason, step_ids: ["s1"]};
    const result = view({...source, requirement_dispositions: [gap]}, "e7");
    expect(result).toMatchObject({query_execution: {requirement_dispositions: [{...gap, gap_ref: "e7.v1"}]}});
    expect(result.recovery?.[0]).toContain("analysis_answer");
    for (const unverified of [{...gap, status: "partial"}, {...gap, reason: "尚在核实"}, {...gap, step_ids: []}]) {
      const other = view({...source, requirement_dispositions: [unverified]}, "e7");
      expect(other).toMatchObject({query_execution: {requirement_dispositions: [unverified]}});
      expect(JSON.stringify(other)).not.toContain("gap_ref");
      expect(other.recovery ?? []).toEqual([]);
    }
  });
  it("相同不可用原因跨日期只给一次恢复指引，不随表体重复膨胀", () => {
    const source = evidence();
    source.evidence_items = Array.from({length: 20}, (_, index) => ({
      ...fact(`r.f${index}`, "M2", "A", "编码未确认"), date: `2026-07-${String(index + 1).padStart(2, "0")}`,
    }));
    const result = view(source);
    expect(result.unavailable_metrics).toHaveLength(20);
    expect(result.recovery).toHaveLength(1);
    expect(result.recovery?.[0]).toContain("正式指标的百分比编码");
  });
  it("完整原子先签发别名再过滤未知比率，不改变后续事实编号或原始回执", () => {
    const source = evidence(), before = structuredClone(source), result = view(source);
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0]).toMatchObject({metric_code: "M1", date: "2026-07-31", unit: "元", columns: ["ref", "org", "value"],
      rows: [["e1.v1", "A", "1.23亿元"], ["e1.v3", "B", "2.34亿元"]]});
    expect(result.organizations).toEqual({A: "机构A", B: "机构B"});
    expect(result.unavailable_metrics).toMatchObject([{metric_code: "M2", reason: "unknown_percentage_encoding", row_count: 1}]);
    expect(JSON.stringify(result)).not.toMatch(/0\.987654321|e1\.v2|huge-binding|private_internal/);
    expect(result).toMatchObject({result_completeness: "partial", query_execution: {status: "unknown", requirement_dispositions: source.requirement_dispositions},
      gaps: source.gaps, limitations: source.limitations, run_ref: "run-1", scope_id: "scope-1", frame_id: "frame-1"});
    expect(source).toEqual(before);
  });
  it("查询完成只属于当前取数任务，判断边界保留且不修改原回执", () => {
    const source = {...evidence(), complete: true,
      requirement_dispositions: [{id: "q1", question: "查询选中机构的利润同比", status: "completed", step_ids: ["s1"]}],
      verified_findings: {boundary: "仅覆盖所引机构和期间，不证明业务因果。", items: []}};
    const before = structuredClone(source), result = view(source);
    expect(result).toMatchObject({result_completeness: "complete", query_execution: {status: "unknown", requirement_dispositions: source.requirement_dispositions},
      finding_boundary: source.verified_findings.boundary});
    expect(result).not.toHaveProperty("complete");
    expect(result).not.toHaveProperty("requirement_dispositions");
    expect(source).toEqual(before);
  });
  it("完成报表日取数仅证实观测值，不签发整道期间问题已完成", () => {
    const question = "报表属于哪个季度，从季初到报表日实现了多少利润？";
    const requirement = {id: "q1", question, status: "completed", step_ids: ["s1"]};
    const source = {...evidence(), execution_mode: "inquiry", complete: true,
      metric_descriptors: [{code: "M1", value_basis: "当日数", semantic_status: "catalog_only",
        description: "", explanation: "", quantity_kind: null, frequency: null}],
      plan: {objective: question, steps: [{id: "s1", method: "observe", rationale: "查询报表日利润"}]},
      requirement_dispositions: [requirement]};
    const result = view(source);
    expect(result).toMatchObject({result_completeness: "complete", query_execution: {status: "unknown",
      requirement_dispositions: [{id: "q1", status: "steps_completed", step_ids: ["s1"]}]}});
    expect(result.query_execution).not.toHaveProperty("requirement_dispositions.0.question");
    expect(result.tables[0]).toMatchObject({date: "2026-07-31", measurement_period: "unconfirmed"});
    expect(result.tables[0]?.rows[0]).toEqual(["e1.v1", "A", "1.23亿元"]);
    expect(source.requirement_dispositions[0]).toEqual(requirement);
    const described = {...source, metric_descriptors: [{...source.metric_descriptors[0], quantity_kind: "flow"}]};
    expect(view(described).tables[0]).not.toHaveProperty("measurement_period");
  });
  it("目录描述存在但频率明确未审核时，仍需区分报表值和期间发生额", () => {
    const descriptor = {code: "M1", value_basis: "当日数", semantic_status: "catalog_only",
      quantity_kind: null, frequency: null, description: "利润总金额扣除费用的净额，来自损益表。"};
    const source = {...evidence(), result_completeness: "complete", metric_descriptors: [descriptor],
      evidence_items: [fact("r.f1", "M1", "A", "1.23亿元")]};
    const result = view(source);
    expect(result.tables[0]).toMatchObject({date_role: "observation_only", description: descriptor.description,
      reference_usage: "value_only", rows: [["e1.v1", "A", "1.23亿元"]]});
    expect(result.recovery?.join("")).toContain("核对目录描述是否明确起算日");
    expect(result.tables[0]).toHaveProperty("measurement_period", "unconfirmed");
    const partial = view({...source, result_completeness: "partial",
      plan: {steps: [{method: "compare", comparisons: ["mom"]}]}});
    expect(partial.recovery?.join("")).toContain("不能假设");
    const stock = view({...source, metric_descriptors: [{...descriptor, quantity_kind: "stock"}]});
    expect(stock.recovery?.join("")).not.toContain("核对目录描述是否明确起算日");
  });
  it("报表日不能自动界定期间，明确的区间定义、频率和正式比较口径仍可用", () => {
    const descriptor = {code: "M1", value_basis: "当日数", semantic_status: "catalog_only",
      frequency: null, quantity_kind: null};
    const table = (extra: Record<string, unknown>) => view({...evidence(),
      metric_descriptors: [{...descriptor, ...extra}], evidence_items: [fact("r.f1", "M1", "A", "1.23亿元")]}).tables[0];
    const documented = table({explanation: "自本月初至统计日的累计发生额"});
    expect(documented).toMatchObject({date_role: "observation_only", explanation: "自本月初至统计日的累计发生额"});
    // 保留定义原文用于核对，但不能从“有文字”反推已核实的结构化期间。
    expect(documented).toHaveProperty("measurement_period", "unconfirmed");
    for (const known of [{frequency: "monthly"}, {quantity_kind: "flow"}, {value_basis: "较上月"},
      {analysis_hint: {comparison: "yoy", comparison_role: "difference"}}, {semantic_status: "approved"}]) {
      const result = table(known);
      expect(result).not.toHaveProperty("date_role");
      expect(result).not.toHaveProperty("measurement_period");
    }
  });
  it.each(["ratio", "percent"])("正式增幅在本轮工具、交付和追问中共用基期和角色 %s", encoding => {
    const source = {...evidence(), metric_descriptors: [{code: "R", value_basis: "较同期增幅",
      base_metric_code: "base", comparison_period: "yoy", unit: "%", value_encoding: encoding}],
      evidence_items: [{...fact("r.f1", "R", "A", "1.2%"), value_encoding: encoding}]};
    expect(view(source).tables[0]).toMatchObject({
      comparison_role: "rate", comparison_period: "yoy", answer_ref: "{{e1.v1}}",
    });
    const conflict = {...source, evidence_items: source.evidence_items.map(item =>
      ({...item, comparison_role: "difference", comparison: "yoy"}))};
    expect(view(conflict).tables[0]).not.toMatchObject({reference_usage: "change_or_value"});
  });

  it("比较缺基期区分同源同期间的正式增量和增幅，不能串用", () => {
    const extra = (code: string, base: string, comparison: string, role = "difference") => ({
      code, source_metric_code: base, name: code, binding_ref: code,
      analysis_hint: {comparison, comparison_role: role},
    });
    const candidates = [extra("k1", "M1", "mom"), extra("k2", "M1", "yoy"),
      extra("k3", "M3", "mom"), extra("k4", "M1", "mom", "rate")];
    const source = {...evidence(), result_completeness: "partial",
      metric_descriptors: [{code: "M1", value_basis: "当日数", semantic_status: "catalog_only",
        frequency: null, description: "存款本金", quantity_kind: null}],
      evidence_items: [fact("r.f1", "M1", "A", "1.23亿元")],
      plan: {steps: [{method: "compare", comparisons: ["mom"]}]},
      candidate_map: candidates, followup_metrics: candidates};
    expect(view(source).recovery?.join("")).not.toContain("k1");
    const notice = view({...source, binding_map: {k1: "k1", k2: "k2", k3: "k3", k4: "k4"}}).recovery?.join("");
    expect(notice).toContain("k1");
    expect(notice).not.toMatch(/k2|k3|k4|季内/);
    expect(notice).toContain("跨机构排位直接用 ranking 核验增幅");
    const catalog = view({...source, candidate_map: [
      {code: "delta", binding_ref: "k5"}, {code: "other", binding_ref: "k6"},
    ], binding_map: {k5: "registered", k6: "unrelated"}, followup_metrics: [
      {code: "delta", base_metric_code: "M1", comparison_period: "mom", binding_ref: "registered"},
      {code: "other", base_metric_code: "M1", comparison_period: "yoy", binding_ref: "unrelated"},
    ]}).recovery?.join("");
    expect(catalog).toContain("k5");
    expect(catalog).not.toMatch(/registered|k6/);
    expect(catalog).toContain("comparisons");
    expect(catalog).not.toContain("unrelated");
    const ranked = view({...source, plan: {steps: [{method: "ranking", comparisons: ["mom"]}]},
      candidate_map: [{code: "rate", binding_ref: "k7"}], binding_map: {k7: "r"},
      followup_metrics: [{code: "rate", growth_period: "mom", base_metric_code: "M1", binding_ref: "r"}]});
    expect(ranked.recovery?.join("")).toContain("仍按所选指标排序");
    expect(ranked.recovery?.join("")).toContain("跨机构排位直接用 ranking 核验增幅");
    expect(ranked.recovery?.join("")).not.toContain("两期观测未能完整比较");
    const differencesOnly = view({...source, followup_metrics: candidates.slice(0, 3)});
    expect(differencesOnly.recovery?.join("")).not.toContain("ranking");
    for (const changes of [{result_completeness: "complete"}, {followup_metrics: []}])
      expect(view({...source, ...changes}).recovery?.join("")).not.toContain("k1");
  });
  it("明确percent或ratio编码仍使用服务端展示值，不自行换算", () => {
    const source = evidence(); source.metric_descriptors = [{code: "M1", unit: "元"}, {code: "M2", unit: "%", value_encoding: "ratio"}];
    expect(view(source).tables.flatMap(table => table.rows)).toContainEqual(["e1.v2", "A", "原始值0.987654321"]);
  });
  it("已签发事实有数但单位或比例编码缺失时，只开放原值引用", () => {
    const source = evidence();
    source.metric_descriptors = [{code: "M1", binding_ref: "signed1", unit: null}, {code: "M2", binding_ref: "signed2", unit: "%", value_basis: "较同期"}];
    source.evidence_items = [{...fact("r.f1", "M1", "A", "123.456"), unit: null, value: "123.456"},
      {...fact("r.f2", "M2", "A", "0.123"), value: "0.123"}];
    const result = view(source);
    expect(result.tables).toEqual([]);
    expect(result.unavailable_metrics).toMatchObject([
      {reason: "unknown_unit", raw_rows: [{ref: "e1.v1", org_code: "A", value: "123.456"}]},
      {reason: "unknown_percentage_encoding", reference_usage: "direction_only", raw_rows: [{ref: "e1.v2", org_code: "A", value: "0.123"}]},
    ]);
  });

  it("未知单位及缺值不作为可引用值交给模型", () => {
    const source = evidence(); source.evidence_items = [{...fact("r.f1", "M1", "A", "999999.321"), unit: ""},
      {...fact("r.f2", "M1", "B", "暂无"), value: null}];
    source.metric_descriptors = [];
    const result = view(source);
    expect(result.tables).toEqual([]);
    expect(result.unavailable_metrics.map(item => item.reason)).toEqual(["unknown_unit", "missing_value"]);
    expect(JSON.stringify(result)).not.toMatch(/999999\.321|e1\.v[12]/);
  });
  it("不同指标、日期、单位及基期分开，不截断大结果", () => {
    const source = evidence(); source.metric_descriptors = [{code: "M1", unit: "元"}];
    source.evidence_items = Array.from({length: 360}, (_, index) => ({...fact(`r.f${index}`, "M1", `O${index}`, `${index}元`),
      date: index < 180 ? "2026-07-31" : "2026-08-31", comparison: index % 2 ? "mom" : "yoy"}));
    const result = view(source);
    expect(result.tables).toHaveLength(4);
    expect(result.tables.flatMap(table => table.rows)).toHaveLength(360);
    expect(new Set(result.tables.flatMap(table => table.rows.map(row => row[0]))).size).toBe(360);
  });
  it("排序及计算保留稳定判断引用和必要输入依据，不重复逐值说明", () => {
    const source = evidence(), atoms = source.evidence_items as Record<string, unknown>[];
    atoms.push({ref: "r.c1", type: "calculation", metric_code: "M1", metric_name: "差额", org_code: "A", org_name: "机构A",
      date: "2026-07-31", unit: "元", value: "1", display: "1元", input_refs: ["r.f1", "r.f3"], calculation: {method: "difference"}},
    {ref: "r.j1", type: "observation", judgment_kind: "ranking", rank: 1, position: "top", display: "机构B排名首位",
      input_refs: ["r.f1", "r.f3"], date: "2026-07-31", org_code: "B", higher_count: 0, lower_count: 1, equal_count: 1, mean: "2万元", difference_from_mean: "1万元"},
    {ref: "r.o1", type: "observation", display: "机构A，2026-07-31，测试金额为1.23亿元。"});
    source.observations = [{type: "value", text: "重复的逐值说明"}];
    const result = view(source);
    expect(result.findings).toMatchObject([{ref: "e1.j1", input_refs: ["e1.v3"], metric_code: "M1", rank: 1, rank_ref:"{{e1.j1|format=ranking}}",
      position: "top", higher_count: 0, lower_count: 1, equal_count: 1, mean: "2万元", difference_from_mean: "1万元"}]);
    expect(result.calculations).toMatchObject([{ref: "e1.v4", input_refs: ["e1.v1", "e1.v3"], calculation: {method: "difference"}}]);
    expect(JSON.stringify(result)).not.toContain("重复的逐值说明");
  });
  it.each([false,true])("同业评价只指向已签发的排名统计，优先举所问机构的引用示例 %s",stat=>{
    const source=evidence(), facts=[fact("r.a","M1","A","1元"),fact("r.b","M1","B","2元")];
    const rankings=[...facts].reverse().map((item,index)=>({ref:"r.j"+(index+1),type:"observation",
      judgment_kind:"ranking",rank:index+1,position:"top",org_code:item.org_code,date:item.date,
      display:"已核算名次",higher_count:index,lower_count:1-index,equal_count:1,
      input_refs:facts.map(x=>x.ref),...(stat?{median:"1.5元",difference_from_median:index?"-0.5元":"0.5元"}:{})}));
    const sourceWithTarget={...source,evidence_items:[...facts,...rankings],
      inquiry_target_snapshot:{organizations:{codes:["A"]}}};
    const value=view(sourceWithTarget);
    const projected=projectInquiryMessages([{role:"toolResult",toolName:"metric_query",toolCallId:"ranking",
      details:sourceWithTarget,content:[{type:"text",text:JSON.stringify(value)}],isError:false,timestamp:1}]);
    const message=projected[0];
    if (message?.role!=="toolResult" || message.content[0]?.type!=="text") throw Error("缺少查询回执");
    const help=message.content[0].text;
    expect(help).toContain("{{e1.j2|format=ranking}}");
    expect(help).toContain("{{e1.j2|higher_count}}");
    const projectedHelp: unknown = JSON.parse(help);
    expect(projectedHelp).toMatchObject({ranking_focus:[{
      org_code:"A", answer_ref:"{{e1.v1}}", rank_ref:"{{e1.j2|format=ranking}}",
      statistics:{
        higher_count:{value:1, ref:"{{e1.j2|higher_count}}"}, lower_count:{value:0},
        ...(stat ? {median:{value:"1.5元", ref:"{{e1.j2|median}}"}} : {}),
      },
    }]});
    expect(help).not.toContain("|mean");
    if(stat)expect(help).toContain("{{e1.j2|difference_from_median}}");
    else expect(help).not.toContain("|median");
  });

  it("表格按后端名次排列并保留原引用，不根据金额重新排名，未入榜事实仍保留", () => {
    const source = evidence();
    const facts = [fact("r.f1", "M1", "A", "1元"), fact("r.f2", "M1", "B", "1元"), fact("r.f3", "M1", "C", "1元")];
    source.evidence_items = [...facts, ...[facts[1]!, facts[0]!].map((item, index) => ({ref: `r.j${index + 1}`,
      type: "observation", judgment_kind: "ranking", rank: index + 1, position: "bottom", org_code: item.org_code,
      date: item.date, step_ids: ["s1"], display: "已核算名次", input_refs: facts.map(value => value.ref)}))];
    const before = structuredClone(source), result = view(source);
    expect(result.tables[0]!.rows.map(row => row[0])).toEqual(["e1.v2", "e1.v1", "e1.v3"]);
    expect(result.findings).toMatchObject([
      {ref: "e1.j1", metric_code: "M1", org_code: "B", date: "2026-07-31", rank: 1, input_refs: ["e1.v2"]},
      {ref: "e1.j2", metric_code: "M1", org_code: "A", date: "2026-07-31", rank: 2, input_refs: ["e1.v1"]},
    ]);
    expect(source).toEqual(before);
  });
  it("不同指标和日期各自保持后端排序，完整排名不重复发送全体比较引用", () => {
    const source = evidence(), facts: Record<string, unknown>[] = [], judgments: Record<string, unknown>[] = [];
    for (const [metric, day] of [["M1", "2026-07-31"], ["M3", "2026-08-27"]]) {
      const group = Array.from({length: 60}, (_, index) => ({...fact(`${metric}.f${index}`, metric!, `O${index}`, `${index}元`),
        unit: "元", date: day}));
      facts.push(...group);
      judgments.push(...[...group].reverse().map((item, index) => ({ref: `${metric}.j${index}`, type: "observation",
        judgment_kind: "ranking", rank: index + 1, position: "top", org_code: item.org_code, date: day,
        input_refs: group.map(value => value.ref), display: "已核算名次"})));
    }
    source.evidence_items = [...facts, ...judgments];
    const before = structuredClone(source), result = view(source);
    expect(result.tables.map(table => table.rows[0]![0])).toEqual(["e1.v60", "e1.v120"]);
    expect(result.tables.map(table => table.rows.at(-1)![0])).toEqual(["e1.v1", "e1.v61"]);
    expect(result.findings).toHaveLength(120);
    expect(result.findings.every(item => "display" in item)).toBe(true);
    expect(result.findings.flatMap(item => item.input_refs)).toHaveLength(120);
    expect(source).toEqual(before);
  });
  it("失败来源不投影事实", () => {
    const result = inquiryEvidenceView({...evidence(), status: "failed", error_code: "PERMISSION_DENIED"}, "e1");
    expect(result).toMatchObject({status: "failed", error_code: "PERMISSION_DENIED"});
    expect(result).not.toHaveProperty("tables");
  });
  it("未知比率的派生计算及排序判断不重新暴露不可用值", () => {
    const source = evidence(), atoms = source.evidence_items as Record<string, unknown>[];
    atoms.push({...fact("r.c1", "M1", "A", "9876543元"), type: "calculation", input_refs: ["r.f2"]},
      {...fact("r.c2", "M1", "A", "8765432元"), type: "calculation", input_refs: ["r.c1"]},
      {ref: "r.j1", type: "observation", judgment_kind: "ranking", display: "比率排名首位", input_refs: ["r.f2"]});
    const result = view(source);
    expect(result.tables.flatMap(table => table.rows.map(row => row[0]))).toEqual(["e1.v1", "e1.v3"]);
    expect(result.calculations).toEqual([]); expect(result.findings).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/9876543|8765432|e1\.v[245]|e1\.j1/);
    expect(result.unavailable_metrics).toContainEqual(expect.objectContaining({reason: "unavailable_calculation_input", row_count: 2}));
  });
  it("历史引用沿用原条目e7编号，details及原消息不变", () => {
    const source = evidence(), body = {...source, evidence_ref: "e7"};
    const message = tool(body, source), before = structuredClone(message);
    const projected = projectInquiryMessages([message])[0]!;
    if (projected.role !== "toolResult" || projected.content[0]?.type !== "text") throw new Error("缺少投影");
    expect(JSON.parse(projected.content[0].text).tables[0].rows[0][0]).toBe("e7.v1");
    expect(projected.details).toBe(source); expect(message).toEqual(before);
  });
  it("没有原有eN编号的历史结果不猜编号", () => {
    const source = evidence(), message = tool(source, source);
    expect(projectInquiryMessages([message])[0]).toBe(message);
  });
  it("只有旧短引用的历史正文不重新编号，完整父回执存在时才转换为表格", () => {
    const source = evidence(), atoms = source.evidence_items as Record<string, unknown>[];
    const oldBody = {...source, evidence_ref: "e7", evidence_items: [{...atoms[0], ref: "e7.v1"}, {...atoms[2], ref: "e7.v3"}]};
    const alone = tool(oldBody, undefined);
    expect(projectInquiryMessages([alone])[0]).toBe(alone);
    const parent = {protocol_version: 2, state: {evidence: source}};
    const wrapped = {protocol_version: 2, state: {evidence: oldBody}};
    const projected = projectInquiryMessages([tool(wrapped, parent)])[0]!;
    if (projected.role !== "toolResult" || projected.content[0]?.type !== "text") throw new Error("缺少投影");
    expect(JSON.parse(projected.content[0].text).state.evidence.tables[0].rows.map((row: string[]) => row[0])).toEqual(["e7.v1", "e7.v3"]);
  });
});

describe("调查目录视图", () => {
  it("同正式编码共享定义，保留关键词匹配、分页和未确认语义建议", () => {
    const metric = {code: "M1", binding_ref: "k1", name: "测试金额", aliases: ["余额"], description: "定义", unit: "元",
      value_basis: "当日数", value_encoding: null, limitations: ["不可混加"]};
    const input = {results: [{keyword: "余额", page: 1, has_more: true, items: [{...metric, match_type: "alias"}], semantic_suggestions: []},
      {keyword: "金额", page: 2, has_more: false, items: [metric], semantic_suggestions: [{name: "近似含义", match_type: "semantic"}]}],
    binding_map: {k1: "private-signature"}, candidate_map: [metric]};
    expect(inquiryCatalogView(input)).toEqual({items: [metric], results: [
      {keyword: "余额", page: 1, has_more: true, matches: [{binding_ref: "k1", match_type: "alias"}], semantic_suggestions: []},
      {keyword: "金额", page: 2, has_more: false, matches: [{binding_ref: "k1"}], semantic_suggestions: [{name: "近似含义", match_type: "semantic"}]}]});
  });
  it("同编码定义冲突或绑定指向不同身份时不错误合并", () => {
    for (const second of [{code: "M1", binding_ref: "k1", unit: "万元"}, {code: "M2", binding_ref: "k1", unit: "元"}]) {
      const value = {results: [{items: [{code: "M1", binding_ref: "k1", unit: "元"}]}, {items: [second]}]};
      expect(inquiryCatalogView(value)).toEqual(value);
    }
  });
  it("语义近似条目不升级成正式绑定", () => {
    const result = inquiryCatalogView({results: [{items: [{code: "M1", name: "近似指标", binding_ref: "k9", match_type: "semantic"}]}]});
    expect(JSON.stringify(result)).not.toContain("k9");
    expect(result).toMatchObject({items: [], results: [{matches: [], semantic_suggestions: [{code: "M1", name: "近似指标", match_type: "semantic"}]}]});
  });
});

it("取值展示和原始十进制串不互相替换，未知编码不暴露为可用数值", () => {
  const input = evidence();
  const result = view(input);
  expect(result).toMatchObject({source_values: {"e1.v1": "123456789.0123", "e1.v3": "123456789.0123"}});
  expect(result).not.toHaveProperty(["source_values", "e1.v2"]);
  expect(result.recovery?.join("")).toContain("format=raw");
  expect(result.recovery?.join("")).toContain("{{e1.v1|format=money|unit=亿元}}");
  const ratio = view({...evidence(), metric_descriptors: [{code: "M2", unit: "%", value_encoding: "ratio"}],
    evidence_items: [fact("r.f2", "M2", "A", "1.23%")]});
  expect(ratio.recovery?.join("")).not.toContain("format=money");
});

it("没有查询完成证据时不把零行当作正常缺数", () => {
  const result = view({...evidence(), row_count: 0, evidence_items: [], tasks: [{status: "failed"}]});
  expect(result.query_execution).toMatchObject({status: "failed", failed: 1});
  expect(result.recovery).toBeUndefined();
});

describe("本轮模型上下文只引用已经出现的相同回执", () => {
  const payload = (message: AgentMessage | undefined) => {
    if (message?.role !== "toolResult" || message.content[0]?.type !== "text") throw new Error("投影缺失");
    return JSON.parse(message.content[0].text) as unknown;
  };
  const source = {kind: "analysis_evidence", status: "succeeded", evidence_ref: "e1", run_ref: "r1",
    tables: [{metric_code: "M", rows: [["e1.v1", "A", "100.01"]]}], limitations: ["只有一个统计日"]};
  const first = tool(source, source, "metric_query");
  const batch = tool({kind: "semantic_results", status: "partial", results: [
    source, {...source, evidence_ref: "e2", run_ref: "r2"}, {status: "failed", error_code: "TIMEOUT"},
  ]}, {}, "metric_query");

  it("新查询、失败和原始明细都保留，裁掉首份后自动恢复完整正文", () => {
    const before = structuredClone([first, batch]);
    const projected = projectInquiryMessages([first, batch]);
    expect(payload(projected[1])).toEqual({kind: "semantic_results", status: "partial", results: [
      {kind: "inquiry_query_reuse", status: "succeeded", evidence_ref: "e1", run_ref: "r1", no_new_evidence: true},
      {...source, evidence_ref: "e2", run_ref: "r2"}, {status: "failed", error_code: "TIMEOUT"},
    ]});
    expect(projectInquiryMessages([batch])[0]).toBe(batch);
    expect([first, batch]).toEqual(before);
  });

  it("同范围已完成的观察给模型保留实际数值、短引用、父项和不同口径，执行明细留在原回执", () => {
    const limitations = ["范围随批准的口径，不证明因果"];
    const followups = ["mom","yoy"].map((period, i) => ({
      name:"分项" + period, code:"X" + period, source_metric_code:"X", base_metric_code:"X",
      comparison_period:period, comparison_parent_code:"P" + period, binding_ref:"k"+(i+1),
      semantic_status:"catalog_only", limitations, description:i ? "另一种期间" : "本期",
      methods:["observe"], unit:"元",
    }));
    const view = {...source, plan:{steps:[{id:"s1", method:"observe"}]}, actual_dates:["2026-07-31"],
      date_selection:"exact", organizations:{A:"机构A"}, limitations, gaps:[], result_completeness:"complete",
      tables: [{metric_code:"Pmom", rows:[["e1.v1","A","-100.01"]], comparison_period:"mom", limitations},
        {metric_code:"Pyoy", rows:[["e1.v2","A","99"]], comparison_period:"yoy", limitations}],
      source_values: {"e1.v1":"-100.013","e1.v2":"99.001"}, followup_metrics:followups,
      data_availability:{status:"available",missing_scope:[],missing_scope_truncated:false}, unavailable_metrics:[],
      query_execution:{status:"completed", data_status:"available", failed:0, unfinished:0, truncated:false,
        tasks:[{status:"succeeded"}], requirement_dispositions:[{id:"q",status:"steps_completed"}]},
    };
    const original = {...view,execution_mode:"inquiry",inquiry_target_snapshot:{ref:"current"},complete:true,
      tasks:[{status:"succeeded",truncated:false,data_availability:{status:"available",null_value_count:0}}]};
    const message = tool(view, original, "metric_query");
    const before = structuredClone(message);
    const projected = projectInquiryMessages([message]);
    const visible = payload(projected[0]);
    expect(JSON.stringify(visible).length).toBeLessThan(JSON.stringify(view).length);
    expect(visible).toMatchObject({source_values:view.source_values,limitations,
      tables:view.tables.map(({metric_code,rows,comparison_period})=>({metric_code,rows,comparison_period})),
      followup_metrics:followups.map(({name,code,comparison_parent_code,comparison_period,binding_ref,description}) =>
        ({name,code,comparison_parent_code,comparison_period,binding_ref,description})),
      query_execution:{status:"completed",requirement_dispositions:view.query_execution.requirement_dispositions},
    });
    expect(JSON.stringify(visible)).toContain("catalog_only");
    expect(JSON.stringify(visible).split(limitations[0] ?? "").length).toBe(2);
    expect(message).toEqual(before);
    const contrast = [...view.tables,...view.tables].map((table, i) => ({
      ...table, date:"2026-07-31", comparison_role:i === 3 ? "rate" : "difference",
      reference_usage:"change_or_value", base_name:i < 2 ? "业务甲" : "业务乙",
      rows:[["e1.v"+(i+1),"A","100"]],
    }));
    const selected = tool({...view, tables:contrast}, {...original, inquiry_attribution_goal:"cause"}, "metric_query");
    const comparison = payload(projectInquiryMessages([selected])[0]);
    expect(comparison).toMatchObject({differences_by_period:{
      mom: [["e1.v1","业务甲"],["e1.v3","业务乙"]],
      yoy: [["e1.v2","业务甲"]],
    }});
    expect(comparison).toHaveProperty("tables.3.comparison_role","rate");
    expect(visible).not.toHaveProperty("differences_by_period");
    for (const extra of [{gaps:["部分缺少"]}, {result_completeness:"partial"},
      {plan:{steps:[{method:"filter"}]}}, {query_execution:{...view.query_execution,truncated:true}},
      {unavailable_metrics:[{reason:"unknown_unit"}]}]) {
      const failure = tool({...view,...extra},original,"metric_query");
      expect(projectInquiryMessages([failure])[0]).toBe(failure);
    }
  });

  it("同编号而数值、限制改变或换轮时不复用旧正文", () => {
    const changed = tool({kind: "semantic_results", results: [
      {...source, limitations: []}, {...source, tables: []},
    ]}, {}, "metric_query");
    expect(projectInquiryMessages([first, changed])[1]).toBe(changed);
    expect(projectInquiryMessages([first, {role: "user", content: "换个口径", timestamp: 1}, batch])[2]).toBe(batch);
  });

  it("相同的邻接指标与关系只出现一次，仍可按原页索引找到，不改签发目录", () => {
    const neighbor = {code: "N", name: "相邻指标", binding_ref: "k52", unit: "元", limitations: ["口径需复核"]};
    const relation = {id: "r", parent: "M", children: ["N"], kind: "classification"};
    const page = {related_metrics: [neighbor], relations: [relation], has_more: true, matches: [{binding_ref: "k1"}]};
    const changed = {...page, related_metrics: [{...neighbor, unit: "万元"}], relations: [{...relation, kind: "ratio"}]};
    const body = {items: [], results: [page, {...page, has_more: false}, changed]};
    const message = tool(body, {}, "metric_search");
    const projected = projectInquiryMessages([message]);
    expect(payload(projected[0])).toEqual({items: [], results: [page, {...page, has_more: false,
      related_metrics: [{binding_ref: "k52", code: "N"}], relations: [{id: "r"}]}, changed]});
    expect(payload(message)).toEqual(body);
  });

  it("同轮目录检索只给一份相同定义，换轮、裁掉前文或修改口径都恢复完整内容", () => {
    const item = {code: "X", name: "测试项", binding_ref: "k1", description: "当日余额", unit: "元"};
    const link = {code: "X", binding_ref: "k1"};
    const changed = {...item, unit: "万元"};
    const page = {keyword: "规模", matches: [link], related_metrics: [{...item, explanation: item.description}]};
    const prior = tool({items: [item], results: [page]}, {}, "metric_search");
    const later = tool({items: [item], results: [{...page, keyword: "资金", related_metrics: [changed]}]}, {}, "metric_search");
    const projected = projectInquiryMessages([prior, later]);
    expect(payload(projected[0])).toEqual({items: [item], results: [{...page, related_metrics: [link]}]});
    expect(payload(projected[1])).toEqual({items: [link], results: [
      {...page, keyword: "资金", related_metrics: [changed]},
    ]});
    expect(projectInquiryMessages([later])[0]).toBe(later);
    expect(projectInquiryMessages([prior, {role:"user", content:"新问题", timestamp:2}, later])[2]).toBe(later);
    expect(payload(prior)).toEqual({items:[item],results:[page]});
  });
});


it("同日有数机构数按签发范围给出短引用，不展开全部输入", () => {
  const receipt = {...evidence(), complete:true, sample_counts:[
    {ref:"r.f1", input_refs:["r.f1","r.f3"], metric_code:"M1", date:"2026-07-31", value:2, unit:"家"},
  ]};
  const exposed = view(receipt);
  expect(exposed).toMatchObject({sample_counts:[
    {ref:"e1.v1|sample_count", metric_code:"M1", date:"2026-07-31", value:2, unit:"家"},
  ]});
  expect(JSON.stringify(exposed)).not.toContain("r.f3");
});

it("专题的正式比较候选只随实际可见的原值，比较期间与增幅角色沿用签发回执", () => {
  const topic = {...loanTopic, metric_codes: ["M1"]};
  const data = {...evidence(), binding_map: {k1:"s1", k2:"s2", k3:"s3"},
    candidate_map: [{code:"delta",binding_ref:"k1"}, {code:"rate",binding_ref:"k2"},
      {code:"other",binding_ref:"k3"}],
    followup_metrics: [{code:"delta",binding_ref:"s1",base_metric_code:"M1",comparison_period:"mom"},
      {code:"rate",binding_ref:"s2",base_metric_code:"M1",growth_period:"yoy"},
      {code:"other",binding_ref:"s3",base_metric_code:"M2",comparison_period:"mom"}]};
  const projected = topicEvidenceView(data, "e1", topic);
  expect(projected).toMatchObject({followup_metrics:[
    {code:"delta",binding_ref:"k1",base_metric_code:"M1",comparison_period:"mom"},
    {code:"rate",binding_ref:"k2",base_metric_code:"M1",growth_period:"yoy"}]});
  for (const change of [
    {binding_map:{k1:"s2",k2:"s1"}},
    {followup_metrics:data.followup_metrics.map(item => ({...item,binding_ref:undefined}))},
    {followup_metrics:data.followup_metrics.flatMap(item => [item,{...item,base_metric_code:"M3"}])},
    {followup_metrics:data.followup_metrics.map(item => ({...item,comparison_period:"mom",growth_period:"mom"}))},
  ]) expect(topicEvidenceView({...data,...change}, "e1", topic)).not.toHaveProperty("followup_metrics");
});

it("缺少短引用时不给模型回传目录签名", () => {
  const item = {code:"A",binding_ref:"long-signed-binding",base_metric_code:"M1",comparison_period:"mom"};
  const source = {...evidence(),binding_map:{},candidate_map:[item],followup_metrics:[item]};
  expect(JSON.stringify(inquiryEvidenceView(source, "e1"))).not.toContain(item.binding_ref);
});

it("单行金额可直接引用，正式差额与增幅各按口径展示，多行仍由模型选择机构", () => {
  const point = fact("f", "M1", "A", "1.23亿元");
  const values = [
    point,
    {...point, ref:"delta", metric_code:"D", comparison:"mom", comparison_role:"difference"},
    {...point, ref:"rate", metric_code:"R", unit:"%", value_encoding:"percent", comparison:"mom", comparison_role:"rate"},
  ];
  const single = view({...evidence(), evidence_items:values});
  expect(single.tables).toMatchObject([
    {answer_ref:"{{e1.v1}}"}, {answer_ref:"{{e1.v2|change}}"}, {answer_ref:"{{e1.v3}}"},
  ]);
  const batch = view({...evidence(), evidence_items:[...values, fact("other", "M1", "B", "2.34亿元")]});
  expect(batch.tables[0]).not.toHaveProperty("answer_ref");
});
