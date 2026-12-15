import {describe, expect, it, vi} from "vitest";
import type {AgentMessage} from "@earendil-works/pi-agent-core";
import type {BusinessEvidence} from "../src/answerEvidence.js";
import {BackendApiError, type BackendClient} from "../src/backendClient.js";
import {createAskMetricTools} from "../src/tools/index.js";
import {createInquiryAnswerTool} from "../src/inquiry/runtime.js";
import {createInquiryReportTool} from "../src/inquiry/reportTool.js";
import {createPartialAnalysisTool} from "../src/tools/partialAnalysis.js";
import {MemoryCommandBridge, runTool, testRequestContext} from "../src/tools/testUtils.js";

type ToolResult = {content: [{type: "text"; text: string}]; details: BusinessEvidence; isError?: boolean; terminate?: boolean};

const source = {kind: "analysis_evidence", status: "succeeded", run_ref: "run-1", execution_turn_id: "old-turn",
  result_reused: true, org_codes: ["A"], metric_descriptors: [],
  evidence_items: [{ref: "run-1.f1", type: "fact"}, {ref: "run-1.f2", type: "fact"}]};
const result = {kind: "metric_calculate", status: "succeeded", calculation_ref: {task_id: "task", calculation_id: "calc"},
  run_refs: ["run-1"], inputs: {current: {ref: "run-1.f1", display: "120元", task_id: "task", fact_id: "fact:task:0:metric_value"},
    base: {ref: "run-1.f2", display: "100元", task_id: "task", fact_id: "fact:task:1:metric_value"}},
  limitations: [], evidence_items: [{ref: "calculation.calc.difference", type: "calculation", name: "difference",
    value: "20", unit: "元", display: "20元", input_refs: ["run-1.f1", "run-1.f2"]}]};
const tool = () => {
  const registered = createAskMetricTools().find(item => item.name === "analysis_calculate");
  if (!registered) throw new Error("缺少结果计算入口");
  return registered;
};
function fixture() {
  const analysisCalculate = vi.fn((): Promise<Record<string, unknown>> => Promise.resolve(result));
  const analysisReport = vi.fn(() => Promise.resolve({kind: "business_report", status: "succeeded", public_answer: "差额20元。",
    report: {summary: "差额20元。", sections: [], body_evidence: [{paragraph: 1, evidence_refs: ["calculation.calc.difference"]}]}}));
  const bridge = new MemoryCommandBridge(); bridge.conversationId = "conversation";
  const request = testRequestContext({analysisCalculate, analysisReport} as unknown as BackendClient, bridge,
    {answerEvidence: () => Promise.resolve([{ref: "e1", evidence: source}])});
  return {request, analysisCalculate, analysisReport};
}

describe("已查结果的受控计算", () => {
  it.each(["model_timeout", "model_failure"] as const)("恢复只重验本轮计算 %s", async reason => {
    const test = fixture();
    const current = {...source, result_reused: false, execution_turn_id: "op-1"};
    const received = {...result, execution_turn_id: "op-1", run_refs: ["run-1"]};
    test.request.executionFlow = "inquiry_v1";
    test.request.answerEvidence = async () => [{ref: "e1", evidence: current}, {ref: "e2", evidence: received}];
    await runTool(createPartialAnalysisTool(), {reason}, test.request);
    expect(test.analysisReport).toHaveBeenCalledWith(expect.objectContaining({
      calculation_refs: [result.calculation_ref],
    }), expect.anything());
  });

  it.each(["current", "stale", "foreign"] as const)("超时恢复仅重验绑定本轮有效来源的计算：%s", async mode => {
    const test = fixture();
    const current = {...source, result_reused: false, execution_turn_id: "op-1"};
    const history = {...source, run_ref: "old-run", evidence_items: [{ref: "old.f2", type: "fact"}]};
    const received = {...result, execution_turn_id: mode === "stale" ? "prior-turn" : "op-1",
      run_refs: ["run-1", mode === "foreign" ? "external-run" : "old-run"],
      evidence_items: [{...result.evidence_items[0]!, input_refs: ["run-1.f1", "old.f2"]}]};
    test.request.executionFlow = "inquiry_v1";
    test.request.answerEvidence = async () => [{ref: "e1", evidence: current}, {ref: "e2", evidence: history},
      {ref: "e3", evidence: received}];
    await runTool(createPartialAnalysisTool(), {reason: "model_timeout"}, test.request);
    if (mode === "current") {
      expect(test.analysisReport).toHaveBeenCalledWith(expect.objectContaining({
        run_refs: ["run-1", "old-run"], context_run_refs: ["old-run"], calculation_refs: [result.calculation_ref],
        focus_refs: expect.arrayContaining(["calculation.calc.difference", "run-1.f1", "run-1.f2"]),
      }), expect.anything());
    } else {
      expect(test.analysisReport).toHaveBeenCalledWith(expect.objectContaining({run_refs: ["run-1"]}), expect.anything());
      expect(test.analysisReport).not.toHaveBeenCalledWith(expect.objectContaining({calculation_refs: expect.anything()}), expect.anything());
    }
  });

  it("绑定本轮已读取来源和原问，不手填数值或重复取数", async () => {
    const test = fixture();
    const calculated = await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult;
    expect(test.analysisCalculate).toHaveBeenCalledWith({conversation_id: "conversation", run_refs: ["run-1"],
      current_ref: "run-1.f1", base_ref: "run-1.f2",
      calculation_context: {scope_id: "op-1", user_question: "查询存款余额"}}, expect.any(String), expect.anything());
    expect(calculated.terminate).not.toBe(true);
    expect(calculated.details).toMatchObject({kind: "metric_calculate", execution_turn_id: "op-1"});
    expect(JSON.parse(calculated.content[0].text)).toMatchObject({calculations: [{ref: "e2.v1", display: "20元"}]});
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: source}, {ref: "e2", evidence: calculated.details}]);
    const delivered = await runTool(createInquiryReportTool(), {body: "差额{{e2.v1}}。"}, test.request) as ToolResult;
    expect(delivered.terminate).toBe(true);
    expect(test.analysisReport).toHaveBeenCalledWith(expect.objectContaining({
      summary: "差额{{calculation.calc.difference}}。", run_refs: ["run-1"], context_run_refs: ["run-1"],
      focus_refs: ["calculation.calc.difference"], calculation_refs: [{task_id: "task", calculation_id: "calc"}],
    }), expect.anything());
  });

  it.each(["both", "one", "stale"] as const)("解读独有的比较结果只绑定本轮表中两个原值 %s", async mode => {
    const test = fixture();
    const current = {...source, result_reused: false, execution_turn_id: "op-1"};
    const calculation = {...result, execution_turn_id: mode === "stale" ? "op-0" : "op-1"};
    test.request.answerEvidence = () => Promise.resolve([
      {ref: "e1", evidence: current}, {ref: "e2", evidence: calculation},
    ]);
    await runTool(createInquiryReportTool(), {
      body: mode === "one" ? "期末{{e1.v1}}。" : "|期末|期初|\n|---|---|\n|{{e1.v1}}|{{e1.v2}}|",
      interpretations: [{text: "两期相差{{e2.v1}}。", evidence_refs: ["e2.v1"]}],
    }, test.request);
    expect(test.analysisReport).toHaveBeenCalledOnce();
    if (mode === "both") {
      expect(test.analysisReport.mock.calls).toHaveProperty("0.0.calculation_refs", [result.calculation_ref]);
    } else {
      expect(test.analysisReport.mock.calls).not.toHaveProperty("0.0.calculation_refs");
    }
  });

  it.each([
    ["amount_difference", "current-base", "20", "元", "20元"],
    ["amount_ratio", "current/base", "1.2", "%", "120%"],
    ["reconcile", "current-base-check", "0", "元", "0元"],
    ["reconcile", "current-base-check", "-0.0000000000", "元", "0元"],
    ["reconcile", "current-base-check", "-0.0000000001", "元", "负值，绝对值小于0.01万元"],
    ["reconcile", "current-base-check", "2E-10", "元", "小于0.01万元"],
  ] as const)("跨指标 %s 仅使用已读取的事实，报告重验原始来源和签发身份", async (operation, formula, value, unit, display) => {
    const test = fixture();
    const check = operation === "reconcile";
    const runs = check ? ["run-1", "run-2"] : ["run-1"];
    const atom = {ref: "calculation.calc." + operation, type: "calculation", name: operation, formula, value, unit, display,
      input_refs: ["run-1.f1", "run-1.f2", ...(check ? ["run-2.f1"] : [])]};
    const sources = [{ref: "e1", evidence: source}, {ref: "e2", evidence: {...source, run_ref: "run-2",
      evidence_items: [{ref: "run-2.f1", type: "fact"}]}}];
    test.request.answerEvidence = () => Promise.resolve(sources);
    test.analysisCalculate.mockResolvedValueOnce({...result, run_refs: runs, evidence_items: [atom],
      inputs: {...result.inputs, ...(check ? {check: {ref: "run-2.f1", display: "20元", task_id: "other",
        fact_id: "fact:other:0:metric_value"}} : {})}});
    const calculated = await runTool(tool(), {operation, current_ref: "e1.v1", base_ref: "e1.v2",
      ...(check ? {check_ref: "e2.v1"} : {})}, test.request) as ToolResult;
    expect(test.analysisCalculate).toHaveBeenCalledWith({operation, conversation_id: "conversation", run_refs: runs,
      current_ref: "run-1.f1", base_ref: "run-1.f2", ...(check ? {check_ref: "run-2.f1"} : {}),
      calculation_context: {scope_id: "op-1", user_question: "查询存款余额"}}, expect.any(String), expect.anything());
    const projected: unknown = JSON.parse(calculated.content[0].text);
    expect(projected).toMatchObject({calculations: [{ref: "e3.v1", name: operation, formula, display}]});
    test.request.answerEvidence = () => Promise.resolve([...sources, {ref: "e3", evidence: calculated.details}]);
    if (check) {
      const zero = value === "0" || value === "-0.0000000000";
      expect(projected).toHaveProperty("calculations.0.raw_is_zero", zero);
      expect(projected).toHaveProperty("calculations.0.usage", expect.stringContaining(zero ? "严格为零" : "非零"));
      expect(projected).toHaveProperty("calculations.0.usage", expect.stringContaining("{{e3.v1}}"));
      expect(calculated.details).toMatchObject({evidence_items: [atom]});
      const reused = await runTool(tool(), {operation, current_ref: "e1.v1", base_ref: "e1.v2",
        check_ref: "e2.v1"}, test.request) as ToolResult;
      const reusedView: unknown = JSON.parse(reused.content[0].text);
      expect(reusedView).toMatchObject({reused: true, calculations: [{raw_is_zero: zero}]});
      expect(reusedView).toHaveProperty("calculations.0.usage", expect.stringContaining("{{e3.v1}}"));
      expect(test.analysisCalculate).toHaveBeenCalledOnce();
    } else {
      expect(projected).not.toHaveProperty("calculations.0.raw_is_zero");
    }
    await runTool(createInquiryReportTool(), {body: "测算{{e3.v1}}。"}, test.request);
    expect(test.analysisReport).toHaveBeenCalledWith(expect.objectContaining({
      summary: "测算{{" + atom.ref + "}}。", run_refs: runs, context_run_refs: runs,
      calculation_refs: [result.calculation_ref],
    }), expect.anything());
  });

  it("按本轮回执给出可引用的对账结果，归因只列三项输入时不自动加入试算", async () => {
    const test = fixture();
    const check = {ref: "run-1.f3", type: "fact"};
    const current = {...source, result_reused: false, execution_turn_id: "op-1",
      evidence_items: [...source.evidence_items, check]};
    const query = {ref: "e1", evidence: current};
    test.request.answerEvidence = () => Promise.resolve([query]);
    test.analysisCalculate.mockResolvedValueOnce({...result,
      inputs: {...result.inputs, check: {...result.inputs.base, ref: check.ref, display: "20元", fact_id: "fact:task:2:metric_value"}},
      evidence_items: [{...result.evidence_items[0], name: "reconcile", ref: "calculation.calc.reconcile",
        formula: "current-base-check", display: "0元", value: "0", input_refs: ["run-1.f1", "run-1.f2", check.ref]}]});
    const calculated = await runTool(tool(), {operation: "reconcile", current_ref: "e1.v1", base_ref: "e1.v2",
      check_ref: "e1.v3"}, test.request) as ToolResult;
    expect(JSON.parse(calculated.content[0].text)).toHaveProperty("calculations.0.usage", expect.stringContaining("{{e2.v1}}"));
    test.request.answerEvidence = () => Promise.resolve([query, {ref: "e2", evidence: calculated.details}]);
    const diagnosis = "三项观测值为{{e1.v1}}、{{e1.v2}}、{{e1.v3}}。";
    const delivered = await runTool(createInquiryReportTool(), {diagnosis}, test.request) as ToolResult;
    expect(delivered.terminate).toBe(true);
    expect(test.analysisReport).toHaveBeenCalledOnce();
    expect(test.analysisReport.mock.calls).not.toHaveProperty("0.0.calculation_refs");
    await runTool(createInquiryReportTool(), {diagnosis: diagnosis + "差额为{{e2.v1}}。"}, test.request);
    expect(test.analysisReport.mock.calls).toHaveProperty("1.0.calculation_refs", [result.calculation_ref]);
    expect(test.analysisReport.mock.calls).toHaveProperty("1.0.summary", expect.stringContaining("{{calculation.calc.reconcile}}"));
  });

  it("未知核对项不发出计算请求", async () => {
    const test = fixture();
    const calculated: unknown = await runTool(tool(), {operation: "reconcile", current_ref: "e1.v1", base_ref: "e1.v2",
      check_ref: "e9.v1"}, test.request);
    expect(calculated).toMatchObject({isError: true, details: {error_code: "ANALYSIS_CALCULATION_SOURCE"}});
    expect(test.analysisCalculate).not.toHaveBeenCalled();
  });

  it.each(["missing", "foreign", "swapped", "stale", "operation"] as const)("核对回执不符合原始计算条件时不签为答案依据：%s", async mode => {
    const test = fixture();
    const check = {ref: "run-1.f3", type: "fact"};
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: {...source, evidence_items: [...source.evidence_items, check]}}]);
    test.analysisCalculate.mockResolvedValueOnce({...result,
      run_refs: mode === "foreign" ? ["unknown"] : result.run_refs,
      inputs: {...result.inputs, ...(mode === "missing" ? {} : {check: {...result.inputs.base,
        ref: mode === "stale" ? "old.f3" : check.ref, fact_id: "fact:task:2:metric_value"}})},
      evidence_items: [{...result.evidence_items[0], name: mode === "operation" ? "amount_difference" : "reconcile",
        input_refs: mode === "swapped" ? ["run-1.f2", "run-1.f1", check.ref] : ["run-1.f1", "run-1.f2", check.ref]}]});
    const calculated = await runTool(tool(), {operation: "reconcile", current_ref: "e1.v1", base_ref: "e1.v2",
      check_ref: "e1.v3"}, test.request) as ToolResult;
    expect(calculated).toMatchObject({isError: true, details: {status: "error"}});
    expect(calculated.details).not.toHaveProperty("evidence_items");
    expect(test.analysisReport).not.toHaveBeenCalled();
  });

  it("保留同指标原值差额的空单位，不推断比例编码", async () => {
    const test = fixture();
    test.analysisCalculate.mockResolvedValueOnce({...result,
      evidence_items: [{...result.evidence_items[0], value_policy: "source_raw_v1", unit: null, display: "20"}]});
    const calculated = await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult;
    expect(JSON.parse(calculated.content[0].text)).toMatchObject({calculations: [{display: "20"}]});
    expect(calculated.details).toMatchObject({status: "succeeded", evidence_items: [{unit: null, value_policy: "source_raw_v1"}]});
  });

  it("正文恢复仍携带已签发计算身份和历史关注范围", async () => {
    const test = fixture();
    const calculated = await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult;
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: source}, {ref: "e2", evidence: calculated.details}]);
    test.request.turnMessages = () => Promise.resolve([{role: "toolResult", toolName: "analysis_answer", toolCallId: "first",
      content: [], timestamp: 0, isError: true,
      details: {kind: "analysis_answer", status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_NUMBER"}}]);
    test.analysisReport.mockRejectedValueOnce(new BackendApiError(422, "正文数字无依据", "ANALYSIS_REPORT_NUMBER"));
    const delivered: unknown = await runTool(createInquiryAnswerTool(), {body: "差额{{e2.v1}}。"}, test.request);
    expect(delivered).toMatchObject({terminate: true, details: {kind: "business_report"}});
    expect(test.analysisReport).toHaveBeenLastCalledWith(expect.objectContaining({
      fallback: true, preserve_valid_conclusions: true, summary: "差额{{calculation.calc.difference}}。",
      run_refs: ["run-1"], context_run_refs: ["run-1"],
      focus_refs: ["calculation.calc.difference"], calculation_refs: [{task_id: "task", calculation_id: "calc"}],
    }), expect.anything());
    expect(test.analysisCalculate).toHaveBeenCalledOnce();
  });

  it("未知引用先返回可纠正错误，不查询后端", async () => {
    const test = fixture();
    const calculated = await runTool(tool(), {current_ref: "e99.v1", base_ref: "e1.v2"}, test.request) as ToolResult;
    expect(calculated.isError).toBe(true);
    expect(test.analysisCalculate).not.toHaveBeenCalled();
  });

  it.each([
    [422, "ANALYSIS_CALCULATION_SOURCE", false],
    [409, "CALCULATION_CONFLICT", false],
    [503, "SERVICE_UNAVAILABLE", true],
  ])("计算错误%s向模型和宿主提供相同的重试语义", async (status, code, retryable) => {
    const test = fixture();
    test.analysisCalculate.mockRejectedValueOnce(new BackendApiError(status, "计算条件未满足", code));
    const calculated = await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult;
    expect(calculated.isError).toBe(true);
    expect(calculated.details).toMatchObject({status: "error", error_code: code, retryable});
    expect(JSON.parse(calculated.content[0].text)).toMatchObject({status: "error", error_code: code, retryable});
  });

  it("缺少输入任务身份的回执不作为成功事实进入上下文", async () => {
    const test = fixture();
    // 按契约模拟缺少字段，不能让下游历史授权遇到不完整事实。
    test.analysisCalculate.mockResolvedValueOnce({...result, inputs: {current: {ref: "run-1.f1", display: "120元"},
      base: result.inputs.base}});
    expect(await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request)).toMatchObject({isError: true});
  });

  it("同一轮同一对正式事实的不可重试失败直接复用，修正输入仍可计算", async () => {
    const test = fixture();
    test.analysisCalculate.mockRejectedValueOnce(new BackendApiError(422, "所选指标不同", "ANALYSIS_CALCULATION_METRIC_MISMATCH"));
    const first = await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult;
    const messages: AgentMessage[] = [{role: "toolResult", toolName: "analysis_calculate", toolCallId: "first",
      content: first.content, details: first.details, timestamp: 0, isError: true}];
    test.request.turnMessages = () => Promise.resolve(messages);
    // 原始引用与短引用指向同一事实，不能通过换个引用名称重复执行。
    const repeated = await runTool(tool(), {current_ref: "run-1.f1", base_ref: "run-1.f2"}, test.request) as ToolResult;
    expect(repeated).toMatchObject({isError: true, details: {status: "error", repeated_failure: true,
      error_code: "ANALYSIS_CALCULATION_METRIC_MISMATCH"}});
    expect(test.analysisCalculate).toHaveBeenCalledTimes(1);
    const corrected = await runTool(tool(), {current_ref: "e1.v2", base_ref: "e1.v1"}, test.request) as ToolResult;
    expect(corrected.details.status).toBe("succeeded");
    expect(test.analysisCalculate).toHaveBeenCalledTimes(2);
  });

  it("新回合与服务暂时失败不复用上一条不可重试结论", async () => {
    const test = fixture();
    test.analysisCalculate.mockRejectedValueOnce(new BackendApiError(503, "服务暂不可用", "SERVICE_UNAVAILABLE"));
    const first = await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult;
    const messages: AgentMessage[] = [{role: "toolResult", toolName: "analysis_calculate", toolCallId: "first",
      content: first.content, details: first.details, timestamp: 0, isError: true}];
    test.request.turnMessages = () => Promise.resolve(messages);
    expect((await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult).details.status).toBe("succeeded");
    expect(test.analysisCalculate).toHaveBeenCalledTimes(2);
    test.request.operationId = "op-2";
    messages[0] = {...messages[0]!, details: {...first.details, retryable: false}} as AgentMessage;
    expect((await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult).details.status).toBe("succeeded");
    expect(test.analysisCalculate).toHaveBeenCalledTimes(3);
  });

  it("失败回执保留已授权的两条事实条件，不展示内部引用或伪造计算结果", async () => {
    const test = fixture();
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: {...source, evidence_items: [
      {ref: "run-1.f1", type: "fact", metric_name: "收入变化金额", org_name: "测试行", date: "2026-07-31"},
      {ref: "run-1.f2", type: "fact", metric_name: "收入金额", org_name: "测试行", date: "2026-07-31"},
    ]}}]);
    test.analysisCalculate.mockRejectedValueOnce(new BackendApiError(422, "所选指标不同", "ANALYSIS_CALCULATION_METRIC_MISMATCH"));
    const failed = await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult;
    expect(failed.details).toMatchObject({inputs: {
      current: {metric_name: "收入变化金额", org_name: "测试行", date: "2026-07-31"},
      base: {metric_name: "收入金额", org_name: "测试行", date: "2026-07-31"},
    }});
    expect(failed.details).not.toHaveProperty("evidence_items");
  });

  it.each([new Error("INVALID_CALCULATION_RECEIPT"), new TypeError("fetch failed")])("未知回执或网络错误不要求用户纠正指标口径", async error => {
    const test = fixture();
    test.analysisCalculate.mockRejectedValueOnce(error);
    const failed = await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult;
    expect(failed.details).not.toHaveProperty("retryable", false);
    expect(failed.details).not.toHaveProperty("error_code", "ANALYSIS_CALCULATION_SOURCE");
    expect(failed.details).toHaveProperty("recovery", expect.not.stringContaining("纠正引用"));
  });

  it.each([401, 403])("鉴权失败%s终止相关访问", async status => {
    const test = fixture(), error = new BackendApiError(status, "无权", "FORBIDDEN");
    test.analysisCalculate.mockRejectedValue(error);
    await expect(runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request)).rejects.toBe(error);
  });
});

it("同轮同输入复用成功的计算引用，换序或变更来源仍需后端核验", async () => {
  const test = fixture();
  const args = {current_ref: "e1.v1", base_ref: "e1.v2"};
  const first = await runTool(tool(), args, test.request) as ToolResult;
  test.request.answerEvidence = () => Promise.resolve([
    {ref: "e1", evidence: source}, {ref: "e2", evidence: first.details},
  ]);
  const again = await runTool(tool(), {...args, operation: "compare", base_ref: "run-1.f2"}, test.request) as ToolResult;
  expect(test.analysisCalculate).toHaveBeenCalledOnce();
  expect(again.details).toMatchObject({no_new_evidence: true, evidence_ref: "e2"});
  expect(JSON.parse(again.content[0].text)).toMatchObject({calculations: [{ref: "e2.v1"}]});
  await runTool(tool(), {current_ref: "e1.v2", base_ref: "e1.v1"}, test.request);
  expect(test.analysisCalculate).toHaveBeenCalledTimes(2);
  test.request.answerEvidence = () => Promise.resolve([
    {ref: "e1", evidence: source}, {ref: "e2", evidence: {...first.details, execution_turn_id: "op-0"}},
  ]);
  await runTool(tool(), args, test.request);
  expect(test.analysisCalculate).toHaveBeenCalledTimes(3);
});
