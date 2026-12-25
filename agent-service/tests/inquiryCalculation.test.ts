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
  const formulas = [{expression: "a/b", display: "percent"}, {expression: "a-b", display: "decimal"}];
  const calculation = {bindings: {a: "e1.v1", b: "e1.v2"}, formulas};
  const measured = {...result, inputs: {a: result.inputs.current, b: result.inputs.base},
    evidence_items: formulas.map(({expression}, index) => ({
      ref: "calculation.calc.formula_" + (index + 1), type: "calculation", name: "formula_" + (index + 1),
      formula: expression, input_refs: ["run-1.f1", "run-1.f2"],
      ...(index ? {value: "20", unit: "元", display: "20元"} : {value: "1.2", unit: "%", display: "120%"}),
    }))};

  it("同批只绑定公式实际引用的事实，不将多列的总项当作已核算的差额", async () => {
    const test = fixture();
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: {...source,
      evidence_items: [...source.evidence_items, {ref: "run-1.f3", type: "fact"}]}}]);
    test.analysisCalculate.mockResolvedValue(measured);
    const input = {...calculation, bindings: {...calculation.bindings, total: "e1.v3"}};
    const reply = await runTool(tool(), input, test.request) as ToolResult;
    expect(reply.details.status).toBe("succeeded");
    expect(test.analysisCalculate).toHaveBeenCalledWith(expect.objectContaining({
      bindings: {a: "run-1.f1", b: "run-1.f2"}, formulas,
    }), expect.any(String), expect.anything());
    const invalid = {...input, bindings: {...input.bindings, a: "e1.v99"}};
    expect(await runTool(tool(), invalid, test.request)).toMatchObject({isError: true});
    const stale = {...input, bindings: {...input.bindings, total: "previous.f3"}};
    expect(await runTool(tool(), stale, test.request)).toMatchObject({isError: true});
    expect(test.analysisCalculate).toHaveBeenCalledOnce();
  });

  it.each([
    ["a", "ANALYSIS_CALCULATION_IDENTITY"],
    ["abs(a)", "ANALYSIS_CALCULATION_FORMULA"],
    ["a + missing", "ANALYSIS_CALCULATION_FORMULA"],
  ])("有效事实已取得时按实际公式 %s 提示修正，不要求重复查询", async (expression, code) => {
    const test = fixture();
    const reply = await runTool(tool(), {bindings: calculation.bindings, formulas: [{expression, display: "decimal"}]},
      test.request) as ToolResult;
    expect(reply).toMatchObject({isError: true, details: {error_code: code, retryable: false, inputs: {a: {}}}});
    expect(reply.details).not.toHaveProperty("evidence_items");
    const receipt: unknown = JSON.parse(reply.content[0].text);
    expect(receipt).toMatchObject({error_code: code});
    expect(receipt).toHaveProperty("message", expect.not.stringContaining("请先查询"));
    expect(test.analysisCalculate).not.toHaveBeenCalled();
  });

  it("只引用原事实时仍先核验未参与公式的候选", async () => {
    const test = fixture();
    const input = {bindings: {a: "e1.v1", b: "other.f1"}, formulas: [{expression: "a", display: "decimal"}]};
    expect(await runTool(tool(), input, test.request)).toMatchObject({
      isError: true, details: {error_code: "ANALYSIS_CALCULATION_SOURCE"},
    });
    expect(test.analysisCalculate).not.toHaveBeenCalled();
  });

  it("其他算式用足两个输入也不能把单个原值签发为新测算", async () => {
    const test = fixture();
    const reply: unknown = await runTool(tool(), {...calculation, formulas: [
      {expression: "a", display: "decimal"}, {expression: "a+b", display: "decimal"},
    ]}, test.request);
    expect(reply).toMatchObject({isError: true, details: {
      error_code: "ANALYSIS_CALCULATION_IDENTITY", retryable: false,
    }});
    expect(test.analysisCalculate).not.toHaveBeenCalled();
  });

  it("原值是否严格为零随测算引用传递，不向模型暴露原始小数", async () => {
    const test = fixture();
    test.analysisCalculate.mockResolvedValue({...measured, evidence_items: [
      measured.evidence_items[0],
      {...measured.evidence_items[1], value: "-0.0001", display: "负值，绝对值小于0.01万元", is_zero: false},
    ]});
    const output = await runTool(tool(), calculation, test.request) as ToolResult;
    const projected: unknown = JSON.parse(output.content[0].text);
    expect(projected).toMatchObject({calculations: [
      {ref: "e2.v1"}, {ref: "e2.v2", formula: "a-b", is_zero: false, display: "负值，绝对值小于0.01万元"},
    ], limitations: [expect.stringContaining("e2.v2")]});
    expect(projected).toMatchObject({limitations: [expect.not.stringContaining("e2.v1")]});
    expect(output.content[0].text).not.toContain("-0.0001");
  });

  it("同批多项测算使用本轮原始事实，复用原引用并可用于报告", async () => {
    const test = fixture();
    test.analysisCalculate.mockResolvedValue(measured);
    const first = await runTool(tool(), calculation, test.request) as ToolResult;
    expect(test.analysisCalculate).toHaveBeenCalledWith(expect.objectContaining({
      run_refs: ["run-1"], bindings: {a: "run-1.f1", b: "run-1.f2"}, formulas,
    }), expect.any(String), expect.anything());
    expect(JSON.parse(first.content[0].text)).toMatchObject({calculations: [
      {ref: "e2.v1", display: "120%"}, {ref: "e2.v2", display: "20元"},
    ]});
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: source}, {ref: "e2", evidence: first.details}]);
    const again = await runTool(tool(), calculation, test.request) as ToolResult;
    expect(again.details).toMatchObject({no_new_evidence: true});
    expect(JSON.parse(again.content[0].text)).toMatchObject({calculations: [{ref: "e2.v1"}, {ref: "e2.v2"}]});
    expect(test.analysisCalculate).toHaveBeenCalledOnce();
    await runTool(createInquiryReportTool(), {body: "测算差额{{e2.v2}}。"}, test.request);
    expect(test.analysisReport).toHaveBeenCalledWith(expect.objectContaining({
      summary: "测算差额{{calculation.calc.formula_2}}。", calculation_refs: [measured.calculation_ref],
    }), expect.anything());
  });

  it("后续测算引用本轮已签发的公式，按原始绑定展开，不使用展示值", async () => {
    const test = fixture();
    const previous = {...measured, execution_turn_id: "op-1", evidence_items: [{
      ...measured.evidence_items[0], formula: "a/b", bindings: {a: "run-1.f1", b: "run-1.f2"},
    }]};
    const active = {...source, evidence_items: [...source.evidence_items, {ref: "run-1.f3", type: "fact"}]};
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: active}, {ref: "e2", evidence: previous}]);
    const next = {bindings: {a: "e1.v3", b: "e2.v1"}, formulas: [{expression: "a*b", display: "decimal"}]};
    const formula = "a*(v1/v2)";
    test.analysisCalculate.mockResolvedValueOnce({...result, inputs: {
      a: {...result.inputs.current, ref: "run-1.f3"}, v1: result.inputs.current, v2: result.inputs.base,
    }, evidence_items: [{...result.evidence_items[0], name: "formula_1", formula,
      input_refs: ["run-1.f3", "run-1.f1", "run-1.f2"]}]});
    const reply = await runTool(tool(), next, test.request) as ToolResult;
    expect(reply.details.status).toBe("succeeded");
    expect(test.analysisCalculate).toHaveBeenCalledWith(expect.objectContaining({
      bindings: {a: "run-1.f3", v1: "run-1.f1", v2: "run-1.f2"},
      formulas: [{expression: formula, display: "decimal"}],
    }), expect.any(String), expect.anything());
    previous.execution_turn_id = "prior-turn";
    expect(await runTool(tool(), next, test.request)).toMatchObject({isError: true});
    expect(test.analysisCalculate).toHaveBeenCalledOnce();
  });

  it("拒绝混用两种参数、未授权事实及把派生值当作原始事实", async () => {
    const test = fixture();
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: {...source,
      evidence_items: [...source.evidence_items, {ref: "run-1.c", type: "calculation"}]}}]);
    for (const args of [{...calculation, current_ref: "e1.v1", base_ref: "e1.v2"},
      ...["e2.v2", "e1.v3"].map(b => ({...calculation, bindings: {a: "e1.v1", b}}))]) {
      expect(await runTool(tool(), args, test.request)).toMatchObject({isError: true});
    }
    expect(test.analysisCalculate).not.toHaveBeenCalled();
  });

  it("不接受调换输入、错配公式、伪布尔标记或缺少测算项的返回结果", async () => {
    const test = fixture();
    for (const response of [{...measured, inputs: {a: measured.inputs.b, b: measured.inputs.a}},
      {...measured, evidence_items: measured.evidence_items.map(item => ({...item, formula: "b/a"}))},
      {...measured, evidence_items: measured.evidence_items.map(item => ({...item, is_zero: "false"}))},
      {...measured, evidence_items: measured.evidence_items.slice(1)}]) {
      test.analysisCalculate.mockResolvedValueOnce(response);
      expect(await runTool(tool(), calculation, test.request)).toMatchObject({isError: true});
    }
    expect(test.analysisCalculate).toHaveBeenCalledTimes(4);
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

  it("正文恢复仍携带已签发计算身份和历史关注范围", async () => {
    const test = fixture();
    const calculated = await runTool(tool(), {current_ref: "e1.v1", base_ref: "e1.v2"}, test.request) as ToolResult;
    test.request.answerEvidence = () => Promise.resolve([{ref: "e1", evidence: source}, {ref: "e2", evidence: calculated.details}]);
    test.request.turnMessages = () => Promise.resolve([{role: "toolResult", toolName: "analysis_answer", toolCallId: "first",
      content: [], timestamp: 0, isError: true,
      details: {kind: "analysis_answer", status: "ARGUMENT_ERROR", error_code: "ANALYSIS_REPORT_NUMBER"}}]);
    test.analysisReport.mockRejectedValueOnce(new BackendApiError(422, "正文数字无依据", "ANALYSIS_REPORT_NUMBER"));
    const failure = await runTool(createInquiryAnswerTool(), {body: "差额{{e2.v1}}，阈值999元。"}, test.request) as {details:unknown};
    expect(failure.details).toMatchObject({final_revision:true});
    const previous = await test.request.turnMessages();
    test.request.turnMessages = () => Promise.resolve([...previous, {role:"toolResult",toolName:"analysis_answer",toolCallId:"second",
      content:[],timestamp:1,isError:true,details:failure.details}]);
    const delivered: unknown = await runTool(createInquiryAnswerTool(), {body: "差额{{e2.v1}}。"}, test.request);
    expect(delivered).toMatchObject({terminate: true, details: {kind: "business_report"}});
    expect(test.analysisReport).toHaveBeenLastCalledWith(expect.objectContaining({
      narrative_contract:"model_v1", summary: "差额{{calculation.calc.difference}}。",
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
