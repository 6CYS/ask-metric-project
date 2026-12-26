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
it("问数表格沿用正式正文的金额展示，旧回执保留原展示和引用", () => {
  const source = evidence();
  const atoms = source.evidence_items as Record<string, unknown>[];
  const first = atoms[0];
  if (!first) throw Error("缺少金额事实");
  first.report_display = "12,345.68万元";
  const snapshot = structuredClone(source);
  const result = view(source);
  expect(result.tables[0]?.rows).toEqual([
    ["e1.v1", "A", "12,345.68万元"], ["e1.v3", "B", "2.34亿元"],
  ]);
  expect(source).toEqual(snapshot);
});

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
  it("日期参数未通过工具校验时，反馈字段位置和未执行状态，保留审计原件", () => {
    const args = {target_change: {time: {months: 6, end: "2026-12-31"}}, purpose: "不回显的业务目标"};
    const call = {type: "toolCall", id: "call-1", name: "metric_query", arguments: args};
    const message = 'Validation failed for tool "metric_query":\n  - target_change.time: must not have additional properties'
      + '\n  - target_change.time.expression: must have required properties expression'
      + "\n\nReceived arguments:\n" + JSON.stringify(args, null, 2);
    const messages = [
      {role: "assistant", content: [call]},
      {role: "toolResult", toolName: call.name, toolCallId: call.id, isError: true, timestamp: 0,
        content: [{type: "text", text: message}]},
    ] as AgentMessage[];
    const original = structuredClone(messages);
    const projected = projectInquiryMessages(messages);
    expect(messages).toEqual(original);
    const result = projected[1];
    if (result?.role !== "toolResult" || result.content[0]?.type !== "text") throw Error("缺少参数反馈");
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      action: "revise_arguments", executed: false, issues: [{field: "target_change.time"}],
      instruction: expect.stringContaining("time.expression") as unknown,
    });
    expect(JSON.stringify(projected)).not.toContain(args.purpose);
    expect(JSON.stringify(projected)).not.toContain("2026-12-31");
    const businessError = {...result, details:{code: "ANALYSIS_DATE_UNRESOLVED"},
      content:[{type: "text" as const, text:message}]};
    expect(projectInquiryMessages([messages[0]!, businessError])[1]).toBe(businessError);
  });

  it("回读变动分组时只保留当前可见的完整事实集合，名单与计数均来自同一回执", () => {
    const group = {date: "2026-07-31", period: "ytd", input_refs: ["r.f1", "r.f3"],
      covered_org_codes: ["A", "B"], missing_org_codes: ["C"],
      counts: {M1: {增加: 2}}, groups: [{directions: {M1: "增加"}, org_codes: ["A", "B"], count: 2}]};
    const source = {...evidence(), verified_findings: {direction_groups: [group]}};
    expect(view(source)).toMatchObject({direction_groups: [{
      date: group.date, period: group.period, covered_count: 2, missing_count: 1,
      metrics: [{code: "M1", name: "测试金额", counts: {增加: 2}}],
      groups: [{directions: [["M1", "测试金额", "增加"]], organizations: [["A", "机构A"], ["B", "机构B"]], count: 2}],
    }]});
    for (const missing of ["r.f2", "not-visible"]) {
      const hidden = {...group, input_refs: ["r.f1", missing]};
      expect(view({...source, verified_findings: {direction_groups: [hidden]}})).not.toHaveProperty("direction_groups");
    }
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

  it.each([["较上季", "magnitude"], ["较上季增幅", "magnitude"], ["较年初增幅", "magnitude"],
    ["较上季增幅排名", "value_only"], ["当日数", "value_only"]])("目录比较口径 %s 限定幅度引用", (basis, usage) => {
    const metric = {code: "M2", name: "测试比率" + basis, unit: "%", value_basis: basis, value_encoding: "ratio"};
    const source = {...evidence(), org_codes: ["A"], metric_descriptors: [metric], evidence_items: [
      {...fact("r.f1", "M2", "A", "-1.23%"), value: "-0.0123"},
    ]};
    expect(view(source).tables[0]).toMatchObject({reference_usage: usage});
  });

  it("旧目录把较同期用作基期时，正式增幅指标仍须单独核实编码", () => {
    const code = "ORG_PRVSN_CVR_RT_CMP_SAMEPRD";
    const metric = {code, name: "拨备覆盖比率较同期增幅", value_basis: "较同期", value_policy: "source_raw_v1"};
    const source = {...evidence(), org_codes: ["A"], metric_descriptors: [metric], evidence_items: [
      {...fact("r.f1", code, "A", "-0.0994"), unit: null, value: "-0.0994", value_policy: metric.value_policy},
      {ref: "r.j1", type: "observation", judgment_kind: "comparison_direction", input_refs: ["r.f1"]},
    ]};
    expect(view(source)).toMatchObject({tables: [{reference_usage: "value_only"}], findings: []});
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
    expect(result.tables.slice(2)).toMatchObject([{reference_usage: "magnitude"}, {reference_usage: "magnitude"}]);
    expect(result.findings.map(item => item.ref)).toEqual(["e1.j1", "e1.j2", "e1.j3", "e1.j4"]);
    const projected = topicEvidenceView(source, "e1", loanTopic);
    expect(projected).toHaveProperty("findings.2.display", "不良贷款比率较同期增加。");
    expect(JSON.stringify(projected)).not.toContain("|change");
    expect(projected).toMatchObject({profiles: [{periods: [{facts: {
      ORG_PRVSN_CVR_RT_CMP_SAMEPRD: {ref: "e1.v2", value: "-0.0994000000", direction: "减少", expression: "较同期{{e1.v2|direction}}"},
      ORG_BAD_RT_CMP_SAMEPRD: {ref: "e1.v3", direction: "增加"},
      ORG_BAD_LOAN_BAL_CMP_SAMEPRD: {ref: "e1.v4", direction: "增加", expression: "较同期增加{{e1.v4|magnitude}}"},
    }}]}], metric_dictionary: {
      ORG_PRVSN_CVR_RT_CMP_SAMEPRD: {reference_usage: "direction_only", interpretation: expect.stringContaining("编码")},
      ORG_BAD_LOAN_BAL_CMP_SAMEPRD: {reference_usage: "magnitude"},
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
      query_execution: {status: "completed"}, data_availability: {status: "available"},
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
    expect(result).toMatchObject({row_count: 1, gaps: [], result_completeness: "complete",
      query_execution: {status: "completed", data_status: "available"}});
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
  it("部分有数时只有已执行完的查询才可直接说明缺口，执行失败不能冒充正常缺数", () => {
    const partial = (status: string) => view({...evidence(), row_count: 1, data_availability: {status: "partial"},
      query_execution: {status}, result_completeness: "partial"});
    expect(partial("completed").recovery).toEqual(expect.arrayContaining([expect.stringMatching(/已查范围.*缺口/)]));
    expect(partial("failed").recovery ?? []).toEqual(expect.not.arrayContaining([expect.stringMatching(/已查范围.*缺口/)]));
  });
  it("空查询说明已查范围的缺口，不能当成服务失败或自动更换期间", () => {
    const result = view({...evidence(), row_count: 0, evidence_items: [],
      query_execution: {status: "completed"}, data_availability: {status: "no_records"}, result_completeness: "empty",
      requested_start: "2026-01-01", requested_end: "2026-11-04", date_selection: "range"});
    expect(result).toMatchObject({status: "succeeded", row_count: 0,
      query_execution: {status: "completed", data_status: "no_records"}, result_completeness: "empty",
      requested_start: "2026-01-01", requested_end: "2026-11-04", tables: []});
    expect(result.recovery?.[0]).toContain("本次已查范围");
    expect(result.recovery?.[0]).toContain("更换用户指定的期间");
    expect(inquiryEvidenceView({...evidence(), status: "failed", row_count: 0, evidence_items: []}, "e1"))
      .not.toHaveProperty("recovery");
  });
  it.each(["failed", "not_executed", "partial", "unknown"])("执行状态 %s 时零行不能证明正常缺数", status => {
    const result = view({...evidence(), evidence_items: [], row_count: 0, query_execution: {status},
      result_completeness: "unknown", data_availability: {status: "unknown"}});
    expect(result).toMatchObject({query_execution: {status}, result_completeness: "unknown"});
    expect(result).not.toHaveProperty("recovery");
  });
  it("最近共同日的正式缺口可直接引用，未核实的部分仍保留原处置", () => {
    const reason = "所查范围内没有共同统计日。";
    const source = {...evidence(), date_selection: "latest_common", row_count: 0,
      query_execution: {status: "completed"}, data_availability: {status: "no_values"}, result_completeness: "empty",
      evidence_items: [{type: "gap", display: reason, ref: "run.g1"}]};
    const gap = {id: "q1", status: "gap", reason, step_ids: ["s1"]};
    const result = view({...source, requirement_dispositions: [gap]}, "e7");
    expect(result).toMatchObject({query_execution: {requirement_dispositions: [{...gap, gap_ref: "e7.v1"}]}});
    expect(result.recovery?.[0]).toContain("analysis_answer");
    for (const unverified of [{...gap, status: "partial"}, {...gap, reason: "尚在核实"}, {...gap, step_ids: []}]) {
      const other = view({...source, requirement_dispositions: [unverified]}, "e7");
      expect(other).toMatchObject({query_execution: {requirement_dispositions: [unverified]}});
      expect(JSON.stringify(other)).not.toContain("gap_ref");
      expect(other.recovery?.[0]).not.toContain("analysis_answer");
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
    expect(result).toMatchObject({result_completeness: "partial",
      query_execution: {status: "unknown", requirement_dispositions: source.requirement_dispositions},
      gaps: source.gaps, limitations: source.limitations, run_ref: "run-1", scope_id: "scope-1", frame_id: "frame-1"});
    expect(source).toEqual(before);
  });
  it("查询完成只属于当前取数任务，判断边界保留且不修改原回执", () => {
    const source = {...evidence(), complete: true,
      tasks: [{task_id: "t1", status: "succeeded", truncated: false}],
      requirement_dispositions: [{id: "q1", question: "查询选中机构的利润同比", status: "completed", step_ids: ["s1"]}],
      verified_findings: {boundary: "仅覆盖所引机构和期间，不证明业务因果。", items: []}};
    const before = structuredClone(source), result = view(source);
    expect(result).toMatchObject({result_completeness: "complete",
      query_execution: {scope: "current_batch", status: "completed", requirement_dispositions: source.requirement_dispositions},
      finding_boundary: source.verified_findings.boundary});
    expect(result.query_execution).not.toHaveProperty("complete");
    expect(result).not.toHaveProperty("complete");
    expect(result).not.toHaveProperty("requirement_dispositions");
    expect(source).toEqual(before);
  });
  it("多机构问数提示实际授权范围，不把未报数机构当零值样本", () => {
    const source = {...evidence(), execution_mode: "inquiry", verified_findings: {boundary: "仅限本期。"}};
    expect(view(source)).toHaveProperty("finding_boundary", expect.stringMatching(/仅限本期.*授权.*缺报/));
    expect(view({...source, org_codes: ["A"]})).toMatchObject({finding_boundary: "仅限本期。"});
  });
  it("完成报表日取数仅证实观测值，不签发整道期间问题已完成", () => {
    const question = "报表属于哪个季度，从季初到报表日实现了多少利润？";
    const requirement = {id: "q1", question, status: "completed", step_ids: ["s1"]};
    const source = {...evidence(), execution_mode: "inquiry", complete: true,
      query_execution: {status: "completed"},
      metric_descriptors: [{code: "M1", value_basis: "当日数", semantic_status: "catalog_only",
        description: "", explanation: "", quantity_kind: null, frequency: null}],
      plan: {objective: question, steps: [{id: "s1", method: "observe", rationale: "查询报表日利润"}]},
      requirement_dispositions: [requirement]};
    const result = view(source);
    expect(result).toMatchObject({result_completeness: "complete", query_execution: {status: "completed",
      requirement_dispositions: [{id: "q1", status: "steps_completed", step_ids: ["s1"]}]}});
    expect(result.query_execution).not.toHaveProperty("requirement_dispositions.0.question");
    expect(result.tables[0]).toMatchObject({date: "2026-07-31", measurement_period: "unconfirmed"});
    expect(result.tables[0]?.rows[0]).toEqual(["e1.v1", "A", "1.23亿元"]);
    expect(source.requirement_dispositions[0]).toEqual(requirement);
    for (const defined of [{quantity_kind: "flow"}, {description: "本季度初至报表日累计发生额"}]) {
      const described = {...source, metric_descriptors: [{...source.metric_descriptors[0], ...defined}]};
      expect(view(described).tables[0]).not.toHaveProperty("measurement_period");
    }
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
  it("单机构变动金额按同日同基期的原值绝对值排列，同量级并列，不混入余额、别日、异单位及比率", () => {
    const changes = [
      ["较同期", "元", "-12.02"], ["较同期", "元", "12.01"], ["较同期", "元", "12.020"],
      ["较年初", "元", "25"], ["当日数", "元", "30"], ["较同期", "%", "100"],
      ["较同期", "万元", "100"], ["较同期", "元", "27"],
    ] as const;
    const sample = {...evidence(), org_codes: ["A"], org_names: ["机构A"],
      metric_descriptors: changes.map(([value_basis, unit], i) => ({code: "D" + i, name: "金额" + i, value_basis, unit})),
      evidence_items: changes.map(([, unit, value], i) => ({
        ...fact("f" + i, "D" + i, "A", "展示值"), metric_name: "金额" + i, value, unit, date: i === 7 ? "2026-06-30" : "2026-07-31",
      }))};
    expect(view(sample)).toHaveProperty("absolute_change_order", [[
      [{ref: "e1.v1", metric_name: "金额0"}, {ref: "e1.v3", metric_name: "金额2"}],
      [{ref: "e1.v2", metric_name: "金额1"}],
    ]]);
    expect(view({...sample, org_codes: ["A", "B"]})).not.toHaveProperty("absolute_change_order");
    expect(view({...sample, has_fact_conflicts: true})).not.toHaveProperty("absolute_change_order");
  });

  describe("筛选判断中的组内极值", () => {
    const date = "2026-07-31";
    const descriptors = ["M1", "M2"].map(code => ({
      code, name: code, binding_ref: "binding-" + code, unit: "元", value_basis: "较同期",
    }));
    const values = [
      ["M1", "A", "10"], ["M1", "B", "10.0"], ["M1", "C", "-1"],
      ["M2", "A", "9007199254740992.01"], ["M2", "B", "9007199254740992.02"], ["M2", "C", "9999999999999999"],
    ] as const;
    const facts = values.map(([code, org, value], i) => ({
      ...fact("f" + i, code, org, code === "M2" ? "约九千万亿元" : value + "元"), value, unit: "元",
    }));
    const group = (ref: string, members: string[]) => ({
      type: "filter", ref, date, matched_org_codes: members, count: members.length,
      fact_refs: facts.map(f => f.fact_id), criteria: descriptors.map(m => ({metric_ref: m.binding_ref})),
    });
    const first = group("o1", ["A", "B"]);
    function receipt(groups = [first]) {
      return {...evidence(), org_codes: ["A", "B", "C"], org_names: ["机构A", "机构B", "机构C"],
        metric_descriptors: descriptors, observations: groups, evidence_items: [...facts, ...groups.map(g => ({
          type: "observation", judgment_kind: "filter", ref: g.ref, date, display: "已签发的筛选结论",
          input_refs: facts.map(f => f.ref),
        }))]};
    }

    it("同日交集按原值比较，保留并列，不混入未命中行、另一组或空组", () => {
      const source = receipt([first, group("o2", ["C"]), group("o3", [])]);
      const snapshot = structuredClone(source);
      const result = view(source, "e3");
      expect(result.findings).toMatchObject([
        {ref: "e3.j1", matched_extrema: [
          {metric_code: "M1", max_refs: ["e3.v1", "e3.v2"], min_refs: ["e3.v1", "e3.v2"]},
          {metric_code: "M2", max_refs: ["e3.v5"], min_refs: ["e3.v4"]},
        ]},
        {ref: "e3.j2", matched_extrema: [
          {metric_code: "M1", max_refs: ["e3.v3"], min_refs: ["e3.v3"]},
          {metric_code: "M2", max_refs: ["e3.v6"], min_refs: ["e3.v6"]},
        ]},
        {ref: "e3.j3"},
      ]);
      expect(result.findings[2]).not.toHaveProperty("matched_extrema");
      expect(result).toHaveProperty("finding_boundary", expect.stringContaining("matched_extrema"));
      expect(result.findings).toMatchObject([
        {body_reference: "{{e3.j1}}", count: 2, matched_org_codes: ["A","B"],
          criteria: [{metric_code:"M1"}, {metric_code:"M2"}]},
        {body_reference: "{{e3.j2}}", count: 1, matched_org_codes: ["C"]},
        {body_reference: "{{e3.j3}}", count: 0, matched_org_codes: []},
      ]);
      expect(JSON.stringify(result)).not.toContain("已签发的筛选结论");
      expect(source).toEqual(snapshot);
      expect(JSON.stringify(result)).not.toContain("9007199254740992.02");
    });

    it("同组有事实缺口、错日、不同单位或原值超出精度时不签发局部极值", () => {
      for (const change of [{fact_id: "other"}, {date: "2026-08-31"}, {unit: "万元"}, {value: "1e500"},
        {metadata_version: "another"}]) {
        const source = receipt();
        const atoms = source.evidence_items.map(item => item.ref === "f4" ? {...item, ...change} : item);
        expect(view({...source, evidence_items: atoms}).findings[0]).not.toHaveProperty("matched_extrema");
      }
      expect(view(receipt([{...first, count: 3}])).findings[0]).not.toHaveProperty("matched_extrema");
      const single = receipt([group("single", ["B"])]);
      const atoms = single.evidence_items.map(item => item.ref === "f4" ? {...item, value: "1e500"} : item);
      expect(view({...single, evidence_items: atoms}).findings[0]).not.toHaveProperty("matched_extrema");
    });

    it("同一百分比指标的原值编码不一致时不跨编码比较", () => {
      const source = receipt();
      const metrics = descriptors.map(m => m.code === "M2" ? {...m, unit: "%", value_encoding: "percent"} : m);
      const atoms = source.evidence_items.map(item => {
        if (item.ref === "f3") return {...item, unit: "%", value_encoding: "percent", value: "5.1"};
        if (item.ref === "f4") return {...item, unit: "%", value_encoding: "ratio", value: "0.07"};
        return item;
      });
      const result = view({...source, metric_descriptors: metrics, evidence_items: atoms});
      expect(result.findings[0]).not.toHaveProperty("matched_extrema");
    });

    it("仅汇总按各组签发的家数展示，兼容视图生成后才登记的偏好，原回执仍可用于取证", () => {
      const source = receipt([first, group("o2", ["C"])]);
      const observations = source.observations.map((item, index) => ({...item, count_text: ["条件甲命中2家。", "条件乙命中1家。"][index]}));
      const initial = view(source, "e3");
      const snapshot = structuredClone(initial);
      const summary = {...source, observations: observations.reverse(), inquiry_summary_only: true};
      const displayed = [{ref: "e3.j1", body_reference: "{{e3.j1}}", count: 2},
        {ref: "e3.j2", body_reference: "{{e3.j2}}", count: 1}];
      const early = view(summary, "e3");
      expect(early.findings).toMatchObject(displayed);
      expect(early.findings[0]).not.toHaveProperty("matched_extrema");
      expect(early.findings[0]).not.toHaveProperty("matched_org_codes");
      const projected = projectInquiryMessages([tool(initial, summary, "metric_query")])[0];
      if (projected?.role !== "toolResult" || projected.content[0]?.type !== "text") throw Error("缺少筛选回执");
      expect(JSON.parse(projected.content[0].text)).toMatchObject({findings: displayed});
      expect(projected.content[0].text).not.toContain("max_refs");
      expect(projected.content[0].text).not.toContain("matched_org_codes");
      expect(projected.content[0].text).not.toContain("已签发的筛选结论");
      expect(initial).toEqual(snapshot);
      expect(initial.findings[0]).toMatchObject({matched_org_codes: ["A", "B"]});
      expect(initial.findings[0]).toHaveProperty("matched_extrema");
    });

    it("旧筛选未签发家数文案时仅汇总不回退展示名单，也不从成员推算", () => {
      const source = receipt();
      const summary = {...source, inquiry_summary_only: true};
      expect(view(summary).findings[0]).not.toHaveProperty("display");
      const projected = projectInquiryMessages([tool(view(source), summary, "analysis_read")])[0];
      if (projected?.role !== "toolResult" || projected.content[0]?.type !== "text") throw Error("缺少筛选回执");
      expect(projected.content[0].text).not.toContain("已签发的筛选结论");
      expect(projected.content[0].text).not.toContain("max_refs");
    });

    it("按签发条件区分覆盖、缺数和命中，错日不拼接另一份结论", () => {
      const source = receipt();
      const result = {...first, covered_org_codes: ["A", "B"], missing_org_codes: ["C"],
        criteria: [{metric_ref:"binding-M1", operator:"gt", value:"0", unit:"元", basis:"较同期"}]};
      const finding = view({...source, observations: [result]}).findings[0];
      expect(finding).toMatchObject({count: 2, covered_count: 2, missing_count: 1,
        criteria: [{metric_code:"M1", operator:"gt", value:"0", unit:"元", basis:"较同期"}]});
      const other = view({...source, observations: [{...result, date:"2026-06-30"}]}).findings[0];
      expect(other).not.toHaveProperty("count");
      expect(other).not.toHaveProperty("body_reference");
    });

    it("汇总批次跨来源复用判断编号时，已投影视图和原始回执各自使用本来源的家数", () => {
      const source = receipt();
      const left = {...source, run_ref: "left"};
      const right = {...receipt([group("o1", ["C"])]), run_ref: "right"};
      const body = {kind: "semantic_results", results: [view(left, "e3"), {...right, evidence_ref: "e4"}]};
      const details = {kind: "semantic_results", inquiry_summary_only: true, results: [right, left]};
      const message = projectInquiryMessages([tool(body, details, "metric_query")])[0];
      if (message?.role !== "toolResult" || message.content[0]?.type !== "text") throw Error("缺少筛选回执");
      expect(JSON.parse(message.content[0].text)).toMatchObject({results: [
        {findings: [{ref: "e3.j1", body_reference:"{{e3.j1}}", count:2}]},
        {findings: [{ref: "e4.j1", body_reference:"{{e4.j1}}", count:1}]},
      ]});
      expect(message.content[0].text).not.toContain("max_refs");
    });
  });

  it("排序及计算保留稳定判断引用和必要输入依据，不重复逐值说明", () => {
    const source = evidence(), atoms = source.evidence_items as Record<string, unknown>[];
    atoms.push({ref: "r.c1", type: "calculation", metric_code: "M1", metric_name: "差额", org_code: "A", org_name: "机构A",
      date: "2026-07-31", unit: "元", value: "1", display: "1元", input_refs: ["r.f1", "r.f3"], calculation: {method: "difference"}},
    {ref: "r.j1", type: "observation", judgment_kind: "ranking", rank: 1, position: "top", display: "机构B排名首位",
      input_refs: ["r.f1", "r.f3"], date: "2026-07-31", org_code: "B", higher_count: 0, lower_count: 1, equal_count: 1,
      median: "1.78万元", difference_from_median: "0.56万元", mean: "1.78万元", difference_from_mean: "0.56万元",
      mean_excluding_self: "1.22万元", difference_from_mean_excluding_self: "1.12万元"},
    {ref: "r.o1", type: "observation", display: "机构A，2026-07-31，测试金额为1.23亿元。"});
    source.observations = [{type: "value", text: "重复的逐值说明"}];
    const result = view(source);
    expect(result.findings).toMatchObject([{ref: "e1.j1", input_refs: ["e1.v3"], metric_code: "M1", rank: 1,
      position: "top", higher_count: 0, lower_count: 1, equal_count: 1,
      median: "1.78万元", difference_from_median: "0.56万元", mean: "1.78万元", difference_from_mean: "0.56万元",
      mean_excluding_self: "1.22万元", difference_from_mean_excluding_self: "1.12万元"}]);
    expect(result.calculations).toMatchObject([{ref: "e1.v4", input_refs: ["e1.v1", "e1.v3"], calculation: {method: "difference"}}]);
    expect(result).toHaveProperty("finding_boundary", expect.stringMatching(/findings.*ref.*本行减/));
    expect(JSON.stringify(result)).not.toContain("重复的逐值说明");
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
