import { describe, expect, it } from "vitest";
import { buildJudgeMaterials } from "../src/evaluation/judgeMaterials.js";
import type { ProjectedMessage } from "../src/sessionProjection.js";

function material(...receipts: unknown[]) {
  const messages: ProjectedMessage[] = [
    { role: "user", text: "核对本期结果", entry_id: "u", timestamp: null },
    ...receipts.map((details, i): ProjectedMessage => ({
      role: "tool",
      tool: "tool",
      entry_id: String(i),
      tool_call_id: "call-" + i,
      details,
      is_error: false,
      timestamp: null,
    })),
    { role: "assistant", text: "本期结果已交付。", tools: [], entry_id: "a", timestamp: null },
  ];
  return buildJudgeMaterials({
    turn: {
      id: "t",
      group_id: "g",
      session_id: "s",
      request_id: "req",
      question: "核对本期结果",
      expected: "需核对正式依据",
      status: "completed",
      started_at: "2026-03-05T00:00:00Z",
      finished_at: null,
      review: null,
      result: {
        status: "completed",
        run_status: "completed",
        answer_status: "ok",
        user_entry_id: "u",
        operation_id: "op",
        error_code: null,
        error_message: null,
        timings_ms: {},
      },
    },
    messages,
    history: [],
  });
}

const source = {
  kind: "analysis_evidence",
  status: "succeeded",
  run_ref: "private-run",
  row_count: 2,
  evidence_items: ["2026-01-31", "2026-02-28"].map((date, i) => ({
    type: "fact",
    metric_name: "期末余额",
    org_name: "甲机构",
    date,
    unit: "万元",
    value: String(i + 1),
    ref: "private-ref-" + i,
    fact_id: "private-fact-" + i,
  })),
};
const report = {
  kind: "business_report",
  status: "succeeded",
  answer_policy: "verified_report_v1",
  run_refs: [source.run_ref],
  public_answer: "本期结果已交付。",
  report: { charts: [] },
};
const answer = { kind: "conversation_reply", status: "answered", answer: "本期结果已交付。" };
const refs = source.evidence_items.map((a) => a.ref);
const history = { organizationScopes: [["private-org1", "private-org2"]], tasks: [] };

describe("测评裁判只看本轮正式交付内容", () => {
  it("签发的图、未签发和未知旧记录能区分，无法核验来源时不评分", () => {
    const chart = {
      type: "line",
      title: "期末趋势",
      unit: "万元",
      dates: source.evidence_items.map((a) => a.date),
      source_refs: refs,
      points: source.evidence_items.map((a) => ({
        name: a.date,
        value: a.value,
        display: a.value + "万元",
      })),
      internal: "private-extra",
    };
    const body = material(source, { ...report, report: { charts: [chart] } });
    expect(body).toContain("期末趋势");
    expect(body).toContain('"type":"line"');
    expect(body).toContain('"rows":[[1,1],[1,2]]');
    expect(body).not.toContain("private-");
    expect(material(source, report)).toContain('"charts":[]');
    expect(material(source, { ...report, report: {} })).not.toContain('"charts"');
    expect(
      material(source, {
        ...report,
        report: { charts: [{ ...chart, source_refs: [refs[0], "other"] }] },
      }),
    ).toBeUndefined();
  });

  it("常规图为空时仍识别已签发的归因图，非诊断模式或无效节点不作为交付", () => {
    const parent = {
      metric_code: "private-id",
      metric_name: "总额",
      change_raw: "2",
      change_display: "+2万元",
    };
    const child = {
      metric_code: "private-child",
      metric_name: "分项",
      change_raw: "1",
      change_display: "+1万元",
      contribution_pct: "50",
    };
    const lineage = {
      org_name: "甲机构",
      date: "2026-02-28",
      comparison: "较年初",
      parent,
      children: [child],
    };
    const view = (profile: string, graph: unknown) =>
      material(source, {
        ...report,
        report: { charts: [], presentation: { version: 1, profile }, lineage: graph },
      });
    const body = view("diagnostic", lineage);
    expect(body).toContain('"charts":[]');
    expect(body).toContain('"lineage"');
    expect(body).toContain('"contribution_pct":"50"');
    expect(body).not.toContain("private-");
    expect(view("trend", lineage)).not.toContain('"lineage"');
    expect(view("diagnostic", { ...lineage, children: [parent] })).toBeUndefined();
  });

  it("按终稿选出计算回执，内部标识不作为评分材料，跨轮或输入错位均待核", () => {
    const atom = {
      type: "calculation",
      ref: "private-calc.f",
      name: "formula_1",
      formula: "b-a",
      bindings: { a: refs[0], b: refs[1] },
      input_refs: refs,
      value: "1.000000",
      display: "1万元",
      unit: "万元",
      calculation_id: "private-calc",
    };
    const receipt = {
      kind: "metric_calculate",
      status: "succeeded",
      execution_turn_id: "op",
      run_refs: [source.run_ref],
      calculation_ref: { task_id: "private-task", calculation_id: atom.calculation_id },
      evidence_items: [atom],
      limitations: [],
      inputs: Object.fromEntries(
        source.evidence_items.map((a, i) => [i ? "b" : "a", { ...a, task_id: "private-task" }]),
      ),
    };
    const delivery = { ...report, evidence_items: [...source.evidence_items, atom] };
    const body = material(source, receipt, delivery);
    expect(body).toContain('"formula":"v2-v1"');
    expect(body).toContain('"inputs":{"v1":[1,1],"v2":[1,2]}');
    expect(body).toContain("1.000000");
    expect(body).not.toContain("private-");
    expect(material(source, delivery)).toBeUndefined();
    expect(material(source, receipt, report)).toBeUndefined();
    expect(material(source, { ...receipt, execution_turn_id: "other" }, delivery)).toBeUndefined();
    expect(
      material(
        source,
        { ...receipt, inputs: { ...receipt.inputs, a: receipt.inputs.b } },
        delivery,
      ),
    ).toBeUndefined();
    expect(
      material(source, receipt, { ...report, evidence_items: source.evidence_items }),
    ).not.toContain("1.000000");
  });

  it("仅提供授权集合计数，拒绝重复机构与缺失来源", () => {
    const reply = {
      ...answer,
      reply_type: "organization_scope",
      summary_only: true,
      history_sources: history,
    };
    const body = material(reply);
    expect(body).toContain('"organization_count":2');
    expect(body).not.toContain("private-");
    expect(
      material({ ...reply, history_sources: { organizationScopes: [["x"], ["x"]] } }),
    ).toBeUndefined();
    expect(material({ ...reply, history_sources: undefined })).toBeUndefined();
    const calculation = { operator: "difference", left: ["x", "y", "z"], right: ["y"] };
    expect(
      material({ ...reply, history_sources: { organizationScopes: [["x", "z"]], calculation } }),
    ).toContain('"removed":{"count":1}');
    expect(
      material({ ...reply, history_sources: { organizationScopes: [["x", "y"]], calculation } }),
    ).toBeUndefined();
  });

  it("只使用请求、轮次和授权范围一致的目录回执", () => {
    const request = { mode: "examples" };
    const reply = {
      ...answer,
      reply_type: "metric_overview",
      metric_request: request,
      history_sources: history,
    };
    const proof = {
      kind: "metric_discovery_read",
      status: "succeeded",
      operation_id: "op",
      request,
      scope: "all",
      summary_only: false,
      pending: [],
      history_sources: history,
      facts: {
        total: 2,
        groups: [
          {
            label: "万元",
            total: 2,
            has_more: true,
            items: [{ metric_name: "期末余额", metric_code: "private-code" }],
          },
        ],
      },
    };
    const body = material(proof, reply);
    expect(body).toContain("期末余额");
    expect(body).toContain('"has_more":true');
    expect(body).not.toContain("private-");
    expect(material(reply)).toBeUndefined();
    expect(material({ ...proof, operation_id: "other" }, reply)).toBeUndefined();
    expect(
      material({ ...proof, history_sources: { organizationScopes: [] } }, reply),
    ).toBeUndefined();
    expect(material({ ...proof, request: { mode: "union" } }, reply)).toBeUndefined();
    expect(material({ ...proof, summary_only: true }, reply)).not.toContain("期末余额");
  });
});
