import { describe, expect, it, vi } from "vitest";
import type { AgentMessage, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { BackendApiError, BackendClient } from "../src/backendClient.js";
import { createInquiryQueryTools } from "../src/inquiry/queryTools.js";
import { createInquiryReportTool } from "../src/inquiry/reportTool.js";
import { createTopicQueryTool } from "../src/inquiry/topics/tool.js";
import { testLoanPlan, testPlanMetrics } from "./topicPlanFixture.js";
import {
  inquiryAnswerAttempts,
  inquiryBudgetExhausted,
  inquiryPayload,
  inquiryRecoveryAvailable,
  inquiryResponse,
  inquirySystemPrompt,
  inquiryToolAdmission,
  normalizeInquiryArguments,
} from "../src/inquiry/runtime.js";
import { CONVERSATION_REPLY, CONVERSATION_ROUTE_CORRECTION, conversationRouteCorrectionId, createConversationReplyTool } from "../src/tools/turnContract.js";
import { createPartialAnalysisTool, PARTIAL_ANALYSIS } from "../src/tools/partialAnalysis.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";

describe("普通问数首次声明的字段归位", () => {
  const request = { operationId: "op", inquiryTargetContext: { version: 1 as const } };
  const organizations = { mode: "replace", scope: "named", names: ["甲", "乙"] };
  const target_change = { mode: "update", base_ref: "target:previous" };
  it("错误层级的机构与期间只移动一次，已明确的名单和基线保持不变", () => {
    const time = { expression: "上月末", selection: "exact" };
    const args = { target_change, organizations, time };
    const result = normalizeInquiryArguments("metric_query", args, request, []);
    expect(result.args).toEqual({ target_change: { ...target_change, organizations,
      time: { expression: "上月末" }, selection: "exact" } });
    expect(normalizeInquiryArguments("metric_query", result.args, request, []).fields).toEqual([]);
    expect(args.target_change).not.toHaveProperty("organizations");
    const declared = { ...target_change, organizations };
    expect(normalizeInquiryArguments("metric_query", {target_change: declared, organizations}, request, []).args)
      .toEqual({target_change: declared});
  });
  it("首次查询的顶层主题归入新目标，追问换主题须同时明确必答项", () => {
    const topic = "贷款余额";
    const required_metrics = [{metric_code:"loan"}];
    const declared = {mode:"new", organizations, time:{expression:"上月末"}};
    const args = {method:"observe", metric_refs:["k1"], topic, target_change:declared};
    const normalized = normalizeInquiryArguments("metric_query", args, request, []);
    expect(normalized).toEqual({fields:["topic"], args:{
      method:"observe", metric_refs:["k1"], target_change:{...declared, topic},
    }});
    expect(normalizeInquiryArguments("metric_query", normalized.args, request, []).fields).toEqual([]);
    for (const update of [{target_change:{...target_change, required_metrics}}, {target_change, required_metrics}]) {
      expect(normalizeInquiryArguments("metric_query", {...update, topic}, request, []).args)
        .toEqual({target_change:{...target_change, topic, required_metrics}});
    }
    const repeated = {...target_change, topic};
    expect(normalizeInquiryArguments("metric_query", {target_change:repeated, topic}, request, []).args)
      .toEqual({target_change:repeated});
  });
  it("追问只认原话题，冲突、沿用、补查和已受理的目标不能借顶层主题改写", () => {
    const baseline = {version:1 as const, ref:target_change.base_ref, operationId:"previous", sourceQuestion:"查询",
      topic:"存款余额", organizations:{codes:["A"], names:["甲"]}, time:{date_selection:"latest_snapshot", anchor_date:"2026-12-01"},
      required_metrics:[{metric_code:"deposit"}]};
    const context = {...request, inquiryTargetContext:{...request.inquiryTargetContext, baseline}};
    const repeated = {topic:baseline.topic, target_change:{...target_change, organizations}};
    expect(normalizeInquiryArguments("metric_query", repeated, context, []).args)
      .toEqual({target_change:{...repeated.target_change, topic:baseline.topic}});
    const fresh = {topic:"贷款余额", target_change:{mode:"new"}};
    for (const args of [
      {...fresh, target_change}, {...fresh, target_change:{...target_change, required_metrics:[]}},
      {...fresh, target_change:{...target_change, mode:"continue"}},
      {...fresh, target_change:{mode:"new", topic:baseline.topic}, required_metrics:[{metric_code:"loan"}]},
      {...fresh, independent:true}, {...fresh, target_ref:"approved"},
      {...repeated, target_change:{...target_change, base_ref:"other"}},
    ]) expect(normalizeInquiryArguments("metric_query", args, context, []).args).toBe(args);
    const accepted: AgentMessage = {role:"toolResult", toolCallId:"query", toolName:"metric_query",
      content:[], timestamp:0, isError:false, details:{inquiry_target_snapshot:{...baseline, operationId:"op"}}};
    expect(normalizeInquiryArguments("metric_query", fresh, context, [accepted]).args).toBe(fresh);
  });
  it("追因声明整体归位，冲突时不选择其一；独立观察显式名单只补 named", () => {
    const attribution = {attribution_request: true, attribution_refs:["e1.v2"], attribution_selection:"selected"};
    const args = {target_change, ...attribution};
    const next = normalizeInquiryArguments("metric_query", args, request, []);
    expect(next.args).toEqual({target_change:{...target_change, ...attribution}});
    expect(normalizeInquiryArguments("metric_query", next.args, request, []).fields).toEqual([]);
    const conflict = {...args, target_change:{...target_change, attribution_refs:["another"]}};
    expect(normalizeInquiryArguments("metric_query", conflict, request, []).args).toBe(conflict);
    const named = {independent:true, method:"observe", org_names:["甲","乙"]};
    expect(normalizeInquiryArguments("metric_query", named, request, []).args).toEqual({...named, scope:"named"});
    for (const extra of [{scope:"all_banks"}, {target_change}, {org_names:[]}, {method:"ranking"}]) {
      const obj = {...named, ...extra};
      expect(normalizeInquiryArguments("metric_query", obj, request, []).args).toBe(obj);
    }
  });
  it("首次声明的图表偏好只归位无冲突的值，不能改变其他目标", () => {
    for (const chart_preference of ["none", "auto"]) {
      const args = {target_change, organizations, chart_preference};
      const normalized = normalizeInquiryArguments("metric_query", args, request, []);
      expect(normalized.args).toEqual({target_change:{...target_change, organizations, chart_preference}});
      expect(normalizeInquiryArguments("metric_query", normalized.args, request, []).fields).toEqual([]);
    }
    for (const extra of [{independent:true}, {target_ref:"other"}, {target_change:{...target_change, chart_preference:"none"}}]) {
      const args = {target_change, chart_preference:"auto", ...extra};
      expect(normalizeInquiryArguments("metric_query", args, request, []).args).toBe(args);
    }
  });
  it("仅去除首次明确替换机构时与目标完全一致的重复名单，保留冲突和局部范围", () => {
    const change = {...target_change, organizations, org_names:organizations.names};
    const args = {target_change:change};
    const result = normalizeInquiryArguments("metric_query", args, request, []);
    expect(result.args).toEqual({target_change:{...target_change, organizations}});
    expect(result.fields).toEqual(["target_change.org_names"]);
    expect(args.target_change.org_names).toEqual(["甲","乙"]);
    for (const extra of [
      {org_names:["乙","甲"]}, {org_names:["甲"]}, {organizations:undefined},
      {organizations:{...organizations, mode:"add"}}, {mode:"continue"},
    ]) {
      const conflict = {target_change:{...change, ...extra}};
      expect(normalizeInquiryArguments("metric_query", conflict, request, []).args).toBe(conflict);
    }
    for (const extra of [{scope:"named", org_names:["甲"]}, {independent:true}, {target_ref:"accepted"}]) {
      const local = {...args, ...extra};
      expect(normalizeInquiryArguments("metric_query", local, request, []).args).toBe(local);
    }
  });
  it("一次校正多层字段后即进入稳定形态，不借重复字段改写冲突的名单", () => {
    const time = {expression:"2026-03-04"};
    const args = {target_change:{...target_change,org_names:["甲","乙"]}, organizations, time};
    const actual = normalizeInquiryArguments("metric_query",args,request,[]);
    expect(actual.args).toEqual({target_change:{...target_change,organizations,time}});
    expect(normalizeInquiryArguments("metric_query",actual.args,request,[]).fields).toEqual([]);
    const opposite = {...args,target_change:{...target_change, org_names:["乙","甲"]}};
    expect(normalizeInquiryArguments("metric_query",opposite,request,[]).args.target_change)
      .toMatchObject({organizations,org_names:["乙","甲"]});
  });

  it("重复范围的唯一排除名单不能丢失，冲突名单和不同日期不能自动合并", () => {
    const all = {mode:"replace", scope:"all_banks"};
    const reduced = {...all, exclude_names:["甲","乙"]};
    const time = {expression:"上月末"};
    const args = {organizations:reduced, time, target_change:{mode:"new", organizations:all, time}};
    const normalized = {target_change:{mode:"new", organizations:reduced, time}};
    expect(normalizeInquiryArguments("metric_query",args,request,[]).args).toEqual(normalized);
    expect(normalizeInquiryArguments("metric_query",{...normalized, organizations:all},request,[]).args).toEqual(normalized);
    for (const organizations of [{...all, exclude_names:["甲"]}, {...all, exclude_names:[]}, {mode:"add",scope:"all_banks"}]) {
      const conflict = {...normalized, organizations};
      expect(normalizeInquiryArguments("metric_query",conflict,request,[]).args).toBe(conflict);
    }
    const other = {...normalized, time:{expression:"上年末"}};
    expect(normalizeInquiryArguments("metric_query",other,request,[]).args).toBe(other);
  });
  it("继续最近共同日只接受同一名单和空期间，不擅自重取最新，日期由已交付事实核定", () => {
    const baseline = {version:1 as const, ref:"previous", operationId:"last", sourceQuestion:"比较",
      topic:"余额", organizations:{codes:["a","b"],names:["甲","乙"]}, time:{date_selection:"latest_common"}};
    const context = {operationId:"op", inquiryTargetContext:{version:1 as const, time_contract:3 as const, baseline}};
    const continued = {mode:"continue", base_ref:baseline.ref};
    const local = {target_change:continued, scope:"named",org_names:["甲"],date:"2025-01-01"};
    expect(normalizeInquiryArguments("metric_query",{...local,chart_preference:"none"},context,[]).args)
      .toEqual({...local,target_change:{...continued,chart_preference:"none"}});
    for (const extra of [{time:null}, {organizations}, {organizations:{mode:"replace", names:["甲","乙"]}}, {}]) {
      expect(normalizeInquiryArguments("metric_query", {target_change:continued,...extra}, context, []).args)
        .toEqual({target_change:continued});
    }
    for (const extra of [{time:{expression:"2025-01-01"}}, {organizations:{...organizations,names:["丙"]}},
      {organizations:{mode:"replace",names:["乙","甲"]}},
      {target_change:{...continued, organizations}}, {target_change:{...continued,topic:"存款"}}]) {
      const args = {target_change:continued,...extra};
      expect(normalizeInquiryArguments("metric_query",args,context,[]).args).toEqual(args);
    }
  });
  it("只延续机构期间并声明原指标的新比较时，保留显式比较和日期继承，不改写冲突的标的", () => {
    const baseline = {version:1 as const, ref:"previous", operationId:"last", sourceQuestion:"前次查询",
      topic:"余额", organizations:{codes:["a"],names:["甲"]}, time:{date_selection:"latest_snapshot"},
      required_metrics:[{metric_code:"total"}]};
    const context = {operationId:"op", inquiryTargetContext:{version:1 as const, time_contract:3 as const, baseline}};
    const change = {mode:"continue", base_ref:baseline.ref, required_metrics:[{metric_code:"total", comparisons:["yoy","mom"]}]};
    const query = {method:"compare", metric_refs:["total"], target_change:change};
    const result = normalizeInquiryArguments("metric_query", query, context, []);
    expect(result.args).toEqual({...query, target_change:{...change, mode:"update"}});
    for (const extra of [{organizations}, {time:null}, {topic:"新增主题"},
      {required_metrics:[{metric_code:"other", comparisons:["yoy"]}]},
      {required_metrics:[{metric_code:"total", org_names:["乙"], comparisons:["yoy"]}]}]) {
      const args = {...query, target_change:{...change,...extra}};
      expect(normalizeInquiryArguments("metric_query",args,context,[]).args).toEqual(args);
    }
  });

  it("独立补查、局部机构、已接纳目标和互相冲突的名单不重写", () => {
    for (const extra of [
      {independent:true}, {scope:"named"}, {org_names:["甲"]}, {target_ref:"approved"},
      {target_change:{...target_change, organizations:{...organizations,names:["丙"]}}},
      {target_change:{mode:"continue"}},
    ]) {
      const args = {target_change, organizations, ...extra};
      expect(normalizeInquiryArguments("metric_query", args, request, []).args).toBe(args);
    }
  });
});

describe("正文交付通道提示", () => {
  it.each([false, true])("SSE=%s 时分析和报告均要求先给结论、按基期引用关键变化", (streaming) => {
    const prompt = inquirySystemPrompt("2026-12-08", true, streaming);
    expect(prompt).toMatch(/比较、趋势、归因和报告[^。]*结论[^。]*证据/);
    expect(prompt).toMatch(/同比[^。]*环比[^。]*分开/);
    expect(prompt).toContain("{{e1.v1|change}}");
    expect(prompt).toMatch(/比较或趋势[^。]*body[^。]*interpretations/);
    expect(prompt).toMatch(/comparisons[^。]*操作数/);
    expect(prompt).toMatch(/差额[^。]*比例[^。]*签发/);
    expect(prompt).toMatch(/变动额[^。]*不能[^。]*增幅/);
    const { diagnosis } = createInquiryReportTool().parameters.properties;
    expect(diagnosis).toHaveProperty("description", expect.stringMatching(/已核实[^。]*待核查/));
  });

  it("当前轮已绑定追因后只描述可用回答入口，保留用户选定的调查要求", () => {
    const prompt = inquirySystemPrompt("2026-12-08", true, true, true, true);
    expect(prompt).toContain("先填comparisons");
    expect(prompt).toContain("用户选定");
    expect(prompt).not.toContain("普通取值用body");
    expect(prompt).not.toContain("发现放interpretations");
    expect(prompt).toContain("导航关系不能证明组成或经营原因");
  });

  it("归因按已取得的证据选择调查，不强制首查路径", () => {
    const prompt = inquirySystemPrompt("2026-12-08", true, true);
    expect(prompt).toContain("导航关系不能证明组成或经营原因");
    expect(prompt).toContain("comparison_role");
    expect(prompt).toContain("relation=order");
    expect(prompt).not.toContain("首次用observe");
  });

  it.each([false, true])("专题报告的交付字段在流式开关为 %s 时均对模型可见", (streaming) => {
    const prompt = inquirySystemPrompt("2026-12-08", false, streaming);
    expect(prompt).toContain('document_kind="report"');
  });

  it("默认及关闭流式时保留自然 assistant 正文契约", () => {
    const prompt = inquirySystemPrompt("2026-10-28");
    expect(prompt).toBe(inquirySystemPrompt("2026-10-28", false, false));
    expect(prompt).toContain("普通取值可直接写正常assistant正文");
    expect(prompt).toContain("要求解释原因或贡献时用diagnosis");
  });

  it.each([false, true])(
    "流式开启后按任务选择正文字段，目标协议开关仍独立：%s",
    (targetContext) => {
      const prompt = inquirySystemPrompt("2026-10-28", targetContext, true);
      expect(prompt).toContain("普通取值用body");
      expect(prompt).toContain("要求解释原因或贡献时用diagnosis");
      expect(prompt).not.toContain("report_layout");
      expect(prompt).toContain("charts");
      expect(prompt).not.toContain("不把全文封装成工具参数");
      expect(prompt.includes("普通问数参考资料中的current_target")).toBe(targetContext);
      expect(prompt.includes("comparison_conclusions")).toBe(targetContext);
      expect(prompt.includes("attribution_refs")).toBe(targetContext);
      expect(prompt).toContain("才用respond_without_business_action的greeting");
      expect(prompt).toContain("respond_without_business_action的clarification");
      expect(prompt).toContain("用business_explanation和answer");
    },
  );
});

describe("流式正文的模型输出协议", () => {
  it.each([false, true])("SSE=%s 保持可用动作不变，只约束输出通道", (streaming) => {
    const tools = [
      ...["metric_query", "analysis_chart", "analysis_answer", CONVERSATION_REPLY].map((name) => ({
        function: { name },
      })),
    ];
    const evidence: AgentMessage = {
      role: "toolResult",
      toolCallId: "query",
      toolName: "metric_query",
      content: [],
      timestamp: 0,
      isError: false,
      details: { kind: "analysis_evidence", status: "succeeded" },
    };
    expect(inquiryPayload({ tools }, [], streaming)).toMatchObject({
      tool_choice: streaming ? "required" : "auto",
      tools: [tools[0], tools[1], tools[3]],
    });
    expect(inquiryPayload({ tools }, [evidence], streaming)).toMatchObject({
      tool_choice: streaming ? "required" : "auto",
      tools: tools.slice(0, 3),
    });
    const closing = Array.from({ length: 16 }, () => evidence);
    expect(inquiryPayload({ tools }, closing, streaming)).toMatchObject({
      tool_choice: streaming ? "required" : "auto",
      tools: [tools[2]],
    });
  });
  it.each(["topic_query", "metric_query"])("%s 返回后先提供判断和依据，兼容用的旧解读字段不再引导重复撰写", (toolName) => {
    const request = {operationId:"op", inquiryTargetContext:{version:1 as const}};
    const evidence: AgentMessage = {
      role:"toolResult", toolCallId:"query", toolName, content:[], timestamp:0,
      isError:false, details:{kind:"analysis_evidence", status:"succeeded"},
    };
    const {parameters} = createInquiryReportTool();
    const sent = inquiryPayload({tools:[{name:"analysis_answer", parameters}]}, [evidence], true, "native", request);
    const schema = JSON.stringify(sent.tools);
    expect(sent.tools).toHaveProperty("0.parameters.properties.interpretations.items.properties.comparisons");
    expect(sent.tools).not.toHaveProperty("0.parameters.properties.interpretations.items.properties.text");
    expect(parameters.properties.interpretations.items.properties).toHaveProperty("text");
    expect(schema.indexOf('"interpretations":')).toBeLessThan(schema.indexOf('"diagnosis":'));
    expect(schema.indexOf('"comparisons":')).toBeLessThan(schema.indexOf('"investigation":'));
    expect(schema.indexOf('"interpretations":')).toBeLessThan(schema.indexOf('"body":'));
  });

  it.each([true, false])("模型选择对照和方向，数值高低由原值核算，旧工具仍校验显式顺序 cause=%s", cause => {
    const request = {operationId:"op", inquiryTargetContext:{version:1 as const}};
    const evidence: AgentMessage = {
      role:"toolResult", toolCallId:"query", toolName:"metric_query",content:[],timestamp:0,
      isError:false, details:{kind:"analysis_evidence",status:"succeeded",
        inquiry_target_snapshot:{version:1,ref:"primary",operationId:"op",sourceQuestion:"变化",
          topic:"余额",organizations:{codes:["A"],names:["甲"]}, time:{date_selection:"exact",start:"2026-01-01",end:"2026-01-01"}},
        ...(cause ? {inquiry_attribution_request:"为什么",inquiry_attribution_goal:"cause"} : {})},
    };
    const {parameters} = createInquiryReportTool();
    const sent = inquiryPayload({tools:[{name:"analysis_answer", parameters}]}, [evidence], true, "native", request);
    const plan = "0.parameters.properties." +
      (cause ? "investigation.items.properties" : "interpretations.items.properties.investigation.properties");
    expect(sent.tools).toHaveProperty(plan + ".decision",
      expect.objectContaining({minLength:1, maxLength:160}));
    expect(sent.tools).not.toHaveProperty(plan + ".condition");
    expect(sent.tools).not.toHaveProperty(plan + ".rationale");
    expect(parameters.properties.interpretations.items.properties.investigation.properties).toHaveProperty("rationale");
    const path = "0.parameters.properties." + (cause ? "" : "interpretations.items.properties.") +
      "comparisons.items.properties.relation.anyOf";
    expect(sent.tools).toHaveProperty(path, [
      expect.objectContaining({const:"order"}), expect.objectContaining({const:"direction"}), expect.objectContaining({const:"offset"}),
    ]);
    expect(parameters.properties.interpretations.items.properties.comparisons.items.properties.relation.anyOf)
      .toEqual(expect.arrayContaining([expect.objectContaining({const:"lt"}),expect.objectContaining({const:"gt"})]));
  });
  it("没有可用工具时不向模型发送无法满足的必选工具约束", () => {
    expect(inquiryPayload({ tools: [] }, [], true)).toMatchObject({
      tools: [],
      tool_choice: "auto",
    });
  });
});

describe("分析方法读取入口", () => {
  it("本轮明确没有可用方法时隐藏入口，未提供目录的旧调用仍保留入口", () => {
    const tools = [{name: "business_skill_read"}, {name: "metric_query"}];
    const visible = (request?: Parameters<typeof inquiryPayload>[4]) =>
      inquiryPayload({tools}, [], false, "native", request).tools;
    const base = {operationId: "op"};
    const method = {name: "inquiry-analysis", description: "分析", content: "方法", filePath: "test", disableModelInvocation: false};
    expect(visible()).toEqual(tools);
    expect(visible(base)).toEqual(tools);
    expect(visible({...base, businessSkills: []})).toEqual([tools[1]]);
    expect(visible({...base, businessSkillUnavailable: true})).toEqual([tools[1]]);
    expect(visible({...base, businessSkills: [method]})).toEqual(tools);
    expect(visible({...base, businessSkills: [method], businessSkillsInContext: new Set([method.name])})).toEqual([tools[1]]);
  });
});

describe("计算工具按已有事实提供", () => {
  const tools = ["metric_query", "analysis_read", "analysis_calculate", "analysis_answer"].map(name => ({name}));
  const fact = (ref: string, overrides: Record<string, unknown> = {}) => ({
    ref, type: "fact", fact_id: `fact:${ref}`, metric_code: "M1", org_code: "A",
    date: "2026-07-31", value: "100", unit: "元", ...overrides,
  });
  const source = (facts: unknown[], overrides: Record<string, unknown> = {}) => ({
    kind: "analysis_evidence", status: "succeeded", run_ref: "run-1", execution_turn_id: "op-1",
    metric_descriptors: [{code: "M1", binding_ref: "signed:M1:v1", unit: "元"}],
    evidence_items: facts, ...overrides,
  });
  const receipt = (details: unknown, toolName = "metric_query"): AgentMessage => ({
    role: "toolResult", toolCallId: `${toolName}-result`, toolName, content: [],
    details, isError: false, timestamp: 0,
  });
  const visible = (messages: AgentMessage[]) => inquiryPayload({tools}, messages).tools;

  it("缺少可计算事实时隐藏计算，查询与读取仍开放", () => {
    expect(visible([])).toEqual(tools.slice(0, 2));
    expect(visible([receipt(source([fact("a")]))])).toEqual([tools[0], tools[1], tools[3]]);
    expect(visible([receipt(source([], {row_count: 0}))])).toEqual([tools[0], tools[1], tools[3]]);
  });

  it.each([
    {label: "同机构同日同口径金额", change: {}, metric: {}, available: true},
    {label: "不同机构", change: {org_code: "B"}, metric: {}, available: false},
    {label: "不同日期", change: {date: "2026-06-30"}, metric: {}, available: false},
    {label: "不同量纲", change: {unit: "万元"}, metric: {unit: "万元"}, available: false},
    {label: "不同口径", change: {}, metric: {value_basis: "日均"}, available: false},
    {label: "原值未核实", change: {}, metric: {value_policy: "source_raw_v1"}, available: false},
    {label: "没有有效值", change: {value: null}, metric: {}, available: false},
    {label: "相同事实", change: {fact_id: "fact:a"}, metric: {}, available: false},
  ])("跨指标计算候选仅使用已授权且可比的金额：$label", ({change, metric, available}) => {
    const one = source([fact("a")]);
    const other = source([fact("b", {metric_code: "M2", ...change})], {
      run_ref: "run-2", metric_descriptors: [{code: "M2", binding_ref: "signed:M2:v1", unit: "元", ...metric}],
    });
    expect(visible([receipt(one), receipt(other)])).toEqual(available ? tools : [tools[0], tools[1], tools[3]]);
  });

  it.each([
    {label: "同机构两期", change: {date: "2026-06-30"}},
    {label: "同日跨机构", change: {org_code: "B"}},
    {label: "同机构同日两条事实", change: {}},
  ])("$label仍提供计算，不扩大后端前置条件", ({change}) => {
    expect(visible([receipt(source([fact("a"), fact("b", change)]))])).toEqual(tools);
  });

  it("机构日期同时变化没有可比对，后续成功取数补齐后恢复", () => {
    const messages = [receipt(source([fact("a"), fact("b", {org_code: "B", date: "2026-06-30"})]))];
    expect(visible(messages)).toEqual([tools[0], tools[1], tools[3]]);
    messages.push(receipt(source([fact("c", {date: "2026-06-30"})], {run_ref: "run-2"})));
    expect(visible(messages)).toEqual(tools);
  });

  it("本轮鉴权读取的旧事实可以计算，新用户回合不会自动继承", () => {
    const old = receipt(source([fact("a"), fact("b", {date: "2026-06-30"})], {
      execution_turn_id: "old-op", result_reused: true,
    }), "analysis_read");
    expect(visible([old])).toEqual(tools);
    expect(visible([old, {role: "user", content: "下一问", timestamp: 1}])).toEqual(tools.slice(0, 2));
  });

  it("混合批次按各来源完整事实判断，不因失败分项或不适用指标关闭合法计算", () => {
    const details = {kind: "semantic_results", status: "partial", results: [
      {kind: "inquiry_query_error", status: "error"},
      source([fact("a"), fact("b", {date: "2026-06-30"})]),
      source([fact("ratio", {metric_code: "M2", unit: "%"})], {
        run_ref: "run-2", metric_descriptors: [{code: "M2", binding_ref: "signed:M2:v1", unit: "%", value_encoding: null}],
      }),
    ]};
    expect(visible([receipt(details)])).toEqual(tools);
  });

  it("口径版本不同的同代码事实不能组成一对，匹配版本补齐后恢复", () => {
    const messages = [receipt(source([fact("a")])), receipt(source([fact("b", {date: "2026-06-30"})], {
      run_ref: "run-2", metric_descriptors: [{code: "M1", binding_ref: "signed:M1:v2", unit: "元"}],
    }))];
    expect(visible(messages)).toEqual([tools[0], tools[1], tools[3]]);
    messages.push(receipt(source([fact("c", {org_code: "B"})], {run_ref: "run-3"})));
    expect(visible(messages)).toEqual(tools);
  });

  it("明确未确认百分比编码不能提供计算，已确认编码的事实仍可计算", () => {
    const ratioFacts = [fact("a", {unit: "%"}), fact("b", {unit: "%", date: "2026-06-30"})];
    const descriptors = [{code: "M1", binding_ref: "signed:M1:v1", unit: "%", value_encoding: null}];
    expect(visible([receipt(source(ratioFacts, {metric_descriptors: descriptors}))])).toEqual([tools[0], tools[1], tools[3]]);
    expect(visible([receipt(source(ratioFacts, {metric_descriptors: [{...descriptors[0], value_encoding: "ratio"}]}))])).toEqual(tools);
  });

  it("重复回执和派生计算不能增加原始事实数量", () => {
    const one = source([fact("a"), fact("calc", {type: "calculation"})]);
    expect(visible([receipt(one), receipt(one, "analysis_read")])).toEqual([tools[0], tools[1], tools[3]]);
  });

  it.each([
    {kind: "analysis_evidence", status: "succeeded"},
    source([{ref: "old.fact", type: "fact"}], {metric_descriptors: []}),
  ])("旧回执缺少事实身份时保守保留计算，后端仍最终校验", details => {
    expect(visible([receipt(details, "analysis_read")])).toEqual(tools);
  });

  it("未来查询未回执时不猜测已有事实，完成后自然恢复", () => {
    const pending: AgentMessage = {
      role: "assistant", content: [{type: "toolCall", id: "pending", name: "metric_query", arguments: {}}],
      api: "openai-completions", provider: "test", model: "test", stopReason: "toolUse", timestamp: 0,
      usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
    };
    expect(visible([pending])).toEqual(tools.slice(0, 2));
    expect(visible([pending, receipt(source([fact("a"), fact("b", {date: "2026-06-30"})]))])).toEqual(tools);
  });
});

describe("调查交付边界", () => {
  it("执行前置条件未完成不消耗正文修正机会，总调用预算仍有限", () => {
    const missing: AgentMessage = {
      role: "toolResult",
      toolName: "analysis_answer",
      toolCallId: "target-missing",
      content: [],
      timestamp: 0,
      isError: true,
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        validation_stage: "prerequisite",
        error_code: "INQUIRY_TARGET_INCOMPLETE",
      },
    };
    const invalid: AgentMessage = {
      ...missing,
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        error_code: "ANALYSIS_REPORT_NUMBER",
      },
    };
    expect(inquiryAnswerAttempts([missing, missing])).toBe(0);
    expect(inquiryAnswerAttempts([missing, invalid, missing])).toBe(1);
    expect(inquiryToolAdmission([missing, missing], "metric_query")).toBeUndefined();
    expect(
      inquiryToolAdmission(
        Array.from({ length: 18 }, () => missing),
        "metric_query",
      )?.block.terminate,
    ).toBe(true);
  });

  it.each([
    "ANALYSIS_REPORT_EVIDENCE",
    "ANALYSIS_REPORT_REFERENCE",
    "ANALYSIS_REPORT_SCOPE",
    "ANALYSIS_FORBIDDEN",
  ])("首次取证只解除缺来源前置错误，其他证据错误继续阻止恢复：%s", (code) => {
    const failed: AgentMessage = {
      role: "toolResult",
      toolName: "analysis_answer",
      toolCallId: "failed",
      content: [],
      timestamp: 0,
      isError: true,
      details: { kind: "analysis_answer", status: "ARGUMENT_ERROR", error_code: code },
    };
    const read: AgentMessage = {
      role: "toolResult",
      toolName: "metric_query",
      toolCallId: "read",
      content: [],
      timestamp: 1,
      isError: false,
      details: { kind: "analysis_evidence", status: "succeeded", execution_turn_id: "op-1" },
    };
    expect(inquiryRecoveryAvailable([failed, read], "op-1")).toBe(
      code === "ANALYSIS_REPORT_EVIDENCE",
    );
    expect(inquiryRecoveryAvailable([read, failed, read], "op-1")).toBe(false);
    expect(inquiryRecoveryAvailable([failed, read], "op-2")).toBe(false);
  });

  it("缺证据后真正取得来源才解除该前置错误，正文失败和重复读取不会清零", () => {
    const missing: AgentMessage = {
      role: "toolResult",
      toolName: "analysis_answer",
      toolCallId: "missing",
      content: [],
      timestamp: 0,
      isError: true,
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        error_code: "ANALYSIS_REPORT_EVIDENCE",
      },
    };
    const read: AgentMessage = {
      role: "toolResult",
      toolName: "analysis_read",
      toolCallId: "read",
      content: [],
      timestamp: 1,
      isError: false,
      details: { kind: "analysis_evidence", status: "succeeded" },
    };
    const number: AgentMessage = {
      ...missing,
      toolCallId: "number",
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        error_code: "ANALYSIS_REPORT_NUMBER",
      },
    };
    expect(inquiryAnswerAttempts([missing, missing])).toBe(2);
    expect(inquiryAnswerAttempts([missing, read])).toBe(0);
    expect(inquiryAnswerAttempts([missing, read, number, read])).toBe(1);
    expect(inquiryAnswerAttempts([missing, read, number, read, number])).toBe(2);
  });

  it("普通回复和报告共享当前回合交付次数，旧回合不占用修正预算", () => {
    const attempt = (toolName: string): AgentMessage => ({
      role: "toolResult",
      toolName,
      toolCallId: toolName,
      content: [],
      timestamp: 0,
      isError: true,
      details: {
        kind: toolName === CONVERSATION_REPLY ? "conversation_reply" : "analysis_answer",
        status: "ARGUMENT_ERROR",
      },
    });
    const messages: AgentMessage[] = [
      attempt(CONVERSATION_REPLY),
      { role: "user", content: "当前问题", timestamp: 1 },
      attempt(CONVERSATION_REPLY),
      attempt("analysis_answer"),
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(2);
    expect(
      inquiryAnswerAttempts([...messages, { role: "user", content: "下一问", timestamp: 2 }]),
    ).toBe(0);
  });

  it("交付预算耗尽后只能交付固定失败说明，不能借普通回复输出未核验正文", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        isError: false,
        timestamp: 0,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      ...Array.from({ length: 2 }, (_, index): AgentMessage => ({
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: `failed-${index}`,
        content: [],
        timestamp: index + 1,
        isError: true,
        details: { kind: "analysis_answer", status: "ARGUMENT_ERROR" },
      })),
    ];
    expect(
      inquiryToolAdmission(messages, CONVERSATION_REPLY, { answer: "余额为238亿元。" }),
    ).toMatchObject({ block: { terminate: true } });
    expect(inquiryToolAdmission(messages, "metric_query")).toMatchObject({
      block: { terminate: true },
    });
    expect(
      inquiryToolAdmission(messages, CONVERSATION_REPLY, {
        answer: "本次未能完成回答，请稍后重试。",
      }),
    ).toMatchObject({ block: { terminate: true } });
    const args = { reply_type: "runtime_recovery" };
    const toolCallId = "inquiry-recovery-op-1";
    const recovery = { operationId: "op-1", toolCallId, conversation: { toolCallId, reason: "incomplete" as const } };
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, args, recovery)).toBeUndefined();
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, args, { ...recovery, toolCallId: "other" }))
      .toMatchObject({ block: { terminate: true } });
  });

  it("回答修正期间保留预算内的补查和图表工具", () => {
    const tools = [
      { name: "metric_query" },
      { name: "metric_availability" },
      { name: "analysis_chart" },
      { name: "analysis_answer" },
      { name: CONVERSATION_REPLY },
    ];
    expect(inquiryPayload({ tools }, []).tools).toEqual([...tools.slice(0, 3), tools[4]]);
    expect(inquiryToolAdmission([], "metric_availability")).toBeUndefined();
    const queried: AgentMessage = {
      role: "toolResult",
      toolName: "metric_query",
      toolCallId: "query",
      content: [],
      timestamp: 0,
      isError: false,
      details: { kind: "analysis_evidence", status: "succeeded" },
    };
    expect(inquiryPayload({ tools }, [queried]).tools).toEqual(tools.slice(0, 4));
    const attempted: AgentMessage[] = [
      queried,
      {
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: "attempt",
        content: [],
        details: { kind: "analysis_answer", status: "ARGUMENT_ERROR" },
        timestamp: 0,
        isError: false,
      },
    ];
    expect(inquiryPayload({ tools }, attempted).tools).toEqual(tools.slice(0, 4));
    for (const tool of ["metric_availability", "metric_query", "analysis_read", "analysis_chart"])
      expect(inquiryToolAdmission(attempted, tool)).toBeUndefined();
  });
  it("取数后被拒绝的普通出口不占用首次报告的修正机会", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        timestamp: 0,
        isError: false,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      {
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: "wrong-exit",
        content: [],
        timestamp: 1,
        isError: true,
      },
      {
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: "first-report",
        content: [],
        timestamp: 2,
        isError: false,
        details: {
          kind: "analysis_answer",
          status: "ARGUMENT_ERROR",
          error_code: "ANALYSIS_REPORT_NUMBER",
        },
      },
    ];
    expect(inquiryAnswerAttempts(messages.slice(0, 2))).toBe(0);
    expect(inquiryAnswerAttempts(messages)).toBe(1);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toBeUndefined();
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY)).toMatchObject({
      block: { terminate: false },
    });
  });
  it("SDK 参数失败不挤占正文修正机会，缺少原生批次时不臆测重试轮数", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "analysis_read",
        toolCallId: "read",
        content: [],
        timestamp: 0,
        isError: false,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      {
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: "wrong-exit",
        content: [],
        timestamp: 1,
        isError: true,
      },
      ...Array.from({ length: 2 }, (_, index): AgentMessage => ({
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: `schema-${index}`,
        content: [],
        timestamp: index + 2,
        isError: true,
      })),
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toBeUndefined();
  });
  it("取数前的普通回复失败不能被后续取数清零", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: "first-reply",
        details: { kind: "conversation_reply", status: "ARGUMENT_ERROR" },
        content: [],
        timestamp: 0,
        isError: true,
      },
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        timestamp: 1,
        isError: false,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      {
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: "wrong-exit",
        content: [],
        timestamp: 2,
        isError: true,
      },
      {
        role: "toolResult",
        toolName: "analysis_answer",
        toolCallId: "first-report",
        details: { kind: "analysis_answer", status: "ARGUMENT_ERROR" },
        content: [],
        timestamp: 3,
        isError: true,
      },
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(2);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toMatchObject({
      block: { terminate: true },
    });
  });
  it("无证据回复失败后仍只提供普通出口，上一轮证据不能改变本轮收尾", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "old-query",
        content: [],
        timestamp: 0,
        isError: false,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      { role: "user", content: "解释一下统计口径", timestamp: 1 },
      {
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: "first-reply",
        details: { kind: "conversation_reply", status: "ARGUMENT_ERROR" },
        content: [],
        timestamp: 2,
        isError: true,
      },
    ];
    const tools = [
      { function: { name: "analysis_answer" } },
      { function: { name: CONVERSATION_REPLY } },
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(1);
    expect(inquiryPayload({ tools }, messages).tools).toEqual([tools[1]]);
  });
  it("总工具预算用尽后仅允许收尾，新的用户回合重新计算预算", () => {
    const exhausted: AgentMessage[] = Array.from({ length: 16 }, (_, index) => ({
      role: "toolResult",
      toolName: "metric_query",
      toolCallId: `query-${index}`,
      content: [],
      timestamp: 0,
      isError: false,
      details: { kind: "analysis_evidence", status: "succeeded" },
    }));
    const tools = [{ name: "metric_query" }, { name: "analysis_answer" }];
    expect(inquiryPayload({ tools }, exhausted).tools).toEqual([{ name: "analysis_answer" }]);
    expect(inquiryToolAdmission(exhausted, "metric_query")).toMatchObject({
      block: { terminate: false },
    });
    expect(inquiryToolAdmission(exhausted, "analysis_answer")).toBeUndefined();
    expect(
      inquiryToolAdmission(
        [...exhausted, { role: "user", content: "换一家机构", timestamp: 1 }],
        "metric_query",
      ),
    ).toBeUndefined();
  });
  it("被拒绝的错误出口仍占总工具预算，不形成无上限重试", () => {
    const messages: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        timestamp: 0,
        isError: false,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
      ...Array.from({ length: 15 }, (_, index): AgentMessage => ({
        role: "toolResult",
        toolName: CONVERSATION_REPLY,
        toolCallId: `wrong-exit-${index}`,
        content: [],
        timestamp: index + 1,
        isError: true,
      })),
    ];
    const tools = [
      { name: "metric_query" },
      { name: "analysis_answer" },
      { name: CONVERSATION_REPLY },
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    expect(inquiryPayload({ tools }, messages).tools).toEqual([{ name: "analysis_answer" }]);
    expect(inquiryToolAdmission(messages, "metric_query")).toMatchObject({
      block: { terminate: false },
    });
    expect(inquiryToolAdmission(messages, "analysis_answer")).toBeUndefined();
  });
  it.each([
    "请确认截至2026年8月27日的客户统计口径。",
    "是近30天活跃客户数，还是个人有效贷款客户数？",
    "1. 个人贷款客户；2. 收单商户。请确认您指哪一种。",
  ])("日期、指标名称数字和编号不能阻断澄清：%s", (answer) => {
    expect(inquiryToolAdmission([], CONVERSATION_REPLY, { answer })).toBeUndefined();
  });
  it("只有目录检索时，预算耗尽仍提供澄清出口而不强行要求数值证据", () => {
    const exhausted: AgentMessage[] = Array.from({ length: 16 }, (_, index) => ({
      role: "toolResult",
      toolName: "metric_search",
      toolCallId: `search-${index}`,
      content: [],
      timestamp: 0,
      isError: false,
      details: { kind: "analysis_catalog", status: "succeeded" },
    }));
    const tools = [
      { name: "metric_query" },
      { name: "analysis_answer" },
      { name: CONVERSATION_REPLY },
    ];
    expect(inquiryPayload({ tools }, exhausted).tools).toEqual([{ name: CONVERSATION_REPLY }]);
    expect(inquiryToolAdmission(exhausted, CONVERSATION_REPLY)).toBeUndefined();
    expect(inquiryToolAdmission(exhausted, "metric_query")).toMatchObject({
      block: { terminate: false },
    });
  });
  it("已有真实取数结果时，不能改用普通回复绕过事实交付", () => {
    const queried: AgentMessage[] = [
      {
        role: "toolResult",
        toolName: "metric_query",
        toolCallId: "query",
        content: [],
        isError: false,
        timestamp: 0,
        details: { kind: "analysis_evidence", status: "succeeded" },
      },
    ];
    expect(
      inquiryToolAdmission(queried, CONVERSATION_REPLY, { answer: "余额为未经核验的值。" }),
    ).toMatchObject({ block: { terminate: false } });
  });
  it("普通说明允许没有业务数值的编号步骤", () => {
    expect(
      inquiryToolAdmission([], CONVERSATION_REPLY, {
        answer: "1. 请说明机构。\n2. 请说明统计期。",
      }),
    ).toBeUndefined();
  });
  it.each(["metric_query", "analysis_answer", CONVERSATION_REPLY])(
    "终态后阻止同批尾随工具：%s",
    (name) => {
      const messages: AgentMessage[] = [
        {
          role: "toolResult",
          toolName: "analysis_answer",
          toolCallId: "done",
          content: [],
          details: { kind: "business_report", status: "succeeded" },
          timestamp: 0,
          isError: false,
        },
      ];
      expect(inquiryToolAdmission(messages, name)).toMatchObject({ block: { terminate: true } });
    },
  );
});

describe("连续无进展的原生工具批次", () => {
  function batch(
    id: string,
    results: Array<{
      name?: string;
      failed?: boolean;
      details?: unknown;
      args?: Record<string, unknown>;
    }>,
    pending = 0,
  ): AgentMessage[] {
    const calls = results.map((result, index) => ({
      type: "toolCall" as const,
      id: `${id}-${index}`,
      name: result.name ?? "metric_query",
      arguments: result.args ?? {},
    }));
    return [
      {
        role: "assistant",
        content: calls,
        api: "openai-completions",
        provider: "isolated",
        model: "isolated",
        stopReason: "toolUse",
        timestamp: 0,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      ...results.slice(0, results.length - pending).map((result, index): AgentMessage => ({
        role: "toolResult",
        toolCallId: `${id}-${index}`,
        toolName: result.name ?? "metric_query",
        content: [],
        timestamp: 0,
        isError: result.failed ?? true,
        details: result.details,
      })),
    ];
  }

  it("首次空检索和不同请求的整批复用不关闭调查，仍可正常交付缺口", () => {
    const tools = ["metric_search", "metric_query", "analysis_answer", CONVERSATION_REPLY].map(name => ({name}));
    const catalog = (keyword: string, reused = false) => ({name: "metric_search", failed: false,
      args: {keywords: [keyword]}, details: {kind: "analysis_catalog", status: "succeeded",
        no_new_evidence: reused, search_summary: {candidate_count: 0, has_more: false, reused, exhausted: false}}});
    const messages = ["股利", "现金分红", "利润分配"].flatMap((keyword, index) => batch(`new-${index}`, [catalog(keyword)]));
    const openTools = [tools[0], tools[1], tools[3]];
    expect(inquiryPayload({tools}, messages, true).tools).toEqual(openTools);
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k1"]})).toBeUndefined();
    messages.push(...batch("reuse-one", [catalog("股利", true)]));
    expect(inquiryPayload({tools}, messages, true).tools).toEqual(openTools);
    messages.push(...batch("reuse-two", [catalog("现金分红", true)]));
    expect(inquiryPayload({tools}, messages, true).tools).toEqual(openTools);
    expect(inquiryBudgetExhausted(messages)).toBe(false);
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["其他指标"]})).toBeUndefined();
    const answer = "本次检索未找到适用指标，暂时无法给出金额。";
    const reply = batch("reply", [{name: CONVERSATION_REPLY, args: {answer}}])[0];
    if (reply?.role !== "assistant") throw new Error("缺少交付调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {answer})).toBeUndefined();
    expect(inquiryResponse({...reply, stopReason: "toolUse"}, request, messages)).toEqual(reply);
    messages.push(...batch("invalid-reply", [{name: CONVERSATION_REPLY,
      details: {kind: "conversation_reply", status: "ARGUMENT_ERROR", retryable: true}}]));
    expect(inquiryBudgetExhausted(messages)).toBe(false);
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {answer})).toBeUndefined();
    expect(inquiryPayload({tools}, messages, true).tools).toEqual(openTools);
  });

  describe("空目录无进展时按下一批动作恢复", () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    request.originalMessage = "民营企业数和赚了多少钱分别是多少？";
    const empty = (id: string, keyword: string, extra: Record<string, unknown> = {}) => {
      const messages = batch(id, [{name: "metric_search", failed: false, args: {keywords: [keyword]},
        details: {kind: "analysis_catalog", status: "succeeded", execution_turn_id: request.operationId}}]);
      const receipt = messages[1];
      if (receipt?.role !== "toolResult") throw new Error("缺少目录回执");
      receipt.content = [{type: "text", text: JSON.stringify({results: [{keyword, page: 1, page_size: 12,
        total: 0, has_more: false, matches: [], semantic_retrieval: {status: "disabled"}, ...extra}]})}];
      return messages;
    };
    const search = (keywords: string[]) => ({name: "metric_search", args: {keywords}});
    function next(messages: AgentMessage[], ...calls: Array<{name: string; args: Record<string, unknown>}>) {
      const assistant = batch("next", calls)[0];
      if (assistant?.role !== "assistant") throw new Error("缺少模型动作");
      return inquiryResponse({...assistant, stopReason: "toolUse"}, request, messages).content;
    }
    const first = empty("first", "民营企业数");
    const stalled = [...first, ...empty("alternative", "民企户数")];
    it("不同检索连续查空不能关闭其他指标的目录入口", () => {
      const catalog = batch("catalog", [{name: "metric_search", failed: false,
        details: {kind: "analysis_catalog", status: "succeeded", execution_turn_id: request.operationId,
          candidate_map: [{code: "M1", name: "余额", binding_ref: "k1"}]}}]);
      const tools = [{name: "metric_search"}, {name: "metric_query"}, {name: "business_knowledge_search"}];
      const visible = (history: AgentMessage[]) => inquiryPayload({tools}, history, false, "auto", request).tools;
      const attempts = [...catalog, ...stalled];
      expect(visible(attempts)).toEqual(tools);
      for (const extra of [{has_more: true}, {semantic_retrieval: {status: "unavailable"}},
        {semantic_suggestions: [{name: "相关资料"}]}]) {
        expect(visible([...attempts, ...empty("third", "其他口径", extra)])).toEqual(tools);
      }
      const exhausted = [...attempts, ...empty("third", "其他口径")];
      expect(visible(exhausted)).toEqual(tools);
      expect(visible([...exhausted, ...batch("knowledge", [{name: "business_knowledge_search", failed: false}])])).toEqual(tools);
      expect(visible([...stalled, ...empty("third", "其他口径")])).toEqual(tools);
    });
    it("给替代表达调查机会，下一批全部是已核实的空页时直接交付目录缺口", async () => {
      expect(next(first, search(["民企户数"]))[0]).toMatchObject({name: "metric_search"});
      for (const keyword of ["民营企业数", "民企户数"]) {
        const content = next(stalled, search([keyword]));
        expect(content).toMatchObject([{name: CONVERSATION_REPLY, arguments: {reply_type: "runtime_recovery"}}]);
        const call = content[0];
        if (call?.type !== "toolCall") throw new Error("缺少目录缺口交付调用");
        expect(request.conversationReplyRecovery).toEqual({toolCallId: call.id, reason: "catalog_gap"});
        const result: unknown = await runTool(createConversationReplyTool(), call.arguments, request, undefined, call.id);
        expect(result).toHaveProperty("terminate", true);
        expect(result).toHaveProperty("details.answer", expect.stringContaining("本轮检索"));
        expect(request.conversationReplyRecovery).toBeUndefined();
      }
    });
    it("原问的另一指标、混合批次、知识提供的新术语继续调查", () => {
      expect(next(stalled, search(["净利润"]))[0]).toMatchObject({name: "metric_search"});
      expect(next(stalled, search(["民营企业数", "净利润"]))[0]).toMatchObject({name: "metric_search"});
      expect(next(stalled, search(["民营企业数"]), {name: "business_knowledge_search", args: {query: "民营企业数"}}))
        .toHaveLength(2);
      const knowledge = batch("knowledge", [{name: "business_knowledge_search", failed: false,
        details: {kind: "business_knowledge_search", status: "ok", entries: [{title: "民企口径", text: "正式指标为民营企业法人户数。"}]}}]);
      expect(next([...knowledge, ...stalled], search(["民营企业法人户数"]))[0]).toMatchObject({name: "metric_search"});
    });
    it("恢复会话后仍认可目录回执给过的正式候选和别名", () => {
      const prior = batch("catalog", [{name: "metric_search", failed: false,
        details: {kind: "analysis_catalog", status: "succeeded", execution_turn_id: request.operationId,
          candidate_map: [{code: "M1", name: "个人贷款余额_含贴现当日数", aliases: ["含贴现个贷"]}]}}]);
      expect(next([...prior, ...stalled], search(["个人贷款余额_含贴现当日数", "含贴现个贷"]))[0])
        .toMatchObject({name: "metric_search"});
    });
    it("已有真实候选时，先给模型利用已有候选澄清或取数的机会", () => {
      const catalog = batch("earlier", [{name: "metric_search", failed: false,
        details: {kind: "analysis_catalog", status: "succeeded", execution_turn_id: request.operationId,
          candidate_map: [{code: "M1", name: "个人贷款余额", binding_ref: "k1"}]}}]);
      expect(next([...catalog, ...stalled], search(["民营企业数"]))[0]).toMatchObject({name: "metric_search"});
      const reused = empty("repeat", "民营企业数");
      const receipt = reused[1];
      if (receipt?.role !== "toolResult") throw new Error("缺少目录回执");
      (receipt.details as Record<string, unknown>).no_new_evidence = true;
      expect(next([...catalog, ...stalled, ...reused], search(["民营企业数"]))[0]).toMatchObject({name: CONVERSATION_REPLY});
      expect(next([...catalog, ...stalled, ...reused], {name: "metric_query", args: {metric_refs: ["k1"]}})[0])
        .toMatchObject({name: "metric_query"});
    });
    it("中途成功找到候选，随后已提醒复用空页时仍能结束已查尽的动作", () => {
      const original = empty("original", "零售贷款余额");
      const originalReceipt = original[1];
      if (originalReceipt?.role !== "toolResult") throw new Error("缺少目录回执");
      (originalReceipt.details as Record<string, unknown>).search_pages = [
        {keyword: "零售贷款余额", page: 1, page_size: 12, total: 0, has_more: false},
      ];
      const candidate = empty("candidate", "个人贷款余额", {total: 28, has_more: true, matches: [{binding_ref: "k1"}]});
      const repeated = empty("repeat", "零售贷款");
      const receipt = repeated[1];
      if (receipt?.role !== "toolResult") throw new Error("缺少目录回执");
      Object.assign(receipt.details as object, {no_new_evidence: true, reused: true, search_summary: {
        candidate_count: 0, has_more: false, reused: true, exhausted: false,
      }});
      const messages = [...original, ...candidate, ...repeated];
      expect(next(messages, search(["零售贷款余额"]))[0]).toMatchObject({name: CONVERSATION_REPLY});
      expect(next(messages, search(["其他尚未查过的贷款口径"]))[0]).toMatchObject({name: "metric_search"});
      expect(next([...original, ...candidate, ...empty("new", "零售贷款")], search(["零售贷款余额"]))[0])
        .toMatchObject({name: "metric_search"});
    });
    it("已读完的分页回执可以收束，仍在有效范围的候选页仍可查", () => {
      const former = empty("page1", "贷款客户", {total: 14, has_more: true, matches: [{binding_ref: "k1"}]});
      const receipt = former[1];
      if (receipt?.role !== "toolResult") throw new Error("缺少目录回执");
      (receipt.details as Record<string, unknown>).search_pages = [
        {keyword: "贷款客户", total: 14, has_more: true, page: 1, page_size: 12},
      ];
      const end = {total: 14, has_more: false, page: 3, pagination_status: "exhausted"};
      const messages = [...former, ...empty("page3", "贷款客户", end), ...empty("page4", "贷款客户", {...end, page: 4})];
      expect(next(messages, {name:"metric_search", args:{keywords:["贷款客户"],page:5}})[0]).toMatchObject({name: CONVERSATION_REPLY});
      expect(next(messages, {name:"metric_search", args:{keywords:["贷款客户"],page:2}})[0]).toMatchObject({name:"metric_search"});
    });
    it("早先查询服务报错后即使检索连续为空，也不能把未完成的查询报成目录缺口", () => {
      const error = batch("down", [{name:"metric_query", failed:true, details:{kind:"inquiry_query_error",status:"error",code:"HTTP_503"}}]);
      expect(next([...error, ...stalled], search(["民营企业数"]))[0]).toMatchObject({name:"metric_search"});
    });
    it("语义服务故障、存在建议或仍可翻页时保留补查", () => {
      for (const metadata of [{semantic_retrieval: {status: "unavailable"}},
        {semantic_suggestions: [{name: "企业法人户数"}]}, {has_more: true}]) {
        expect(next([...first, ...empty("changed", "民企户数", metadata)], search(["民营企业数"]))[0])
          .toMatchObject({name: "metric_search"});
      }
    });
    it("已有本轮事实则恢复正式部分报告，不能把已取得的结果说成没有", () => {
      const source = batch("query", [{failed: false, details: {kind: "analysis_evidence", status: "succeeded",
        execution_turn_id: request.operationId, run_ref: "run-current", row_count: 1, evidence_items: []}}]);
      expect(next([...source, ...stalled], search(["民营企业数"]))[0]).toMatchObject({name: PARTIAL_ANALYSIS});
    });
  });
  it("连续返回相同候选后只纠正重复首页一次，其他查询或具体澄清继续执行", () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const keyword = "利润 同期 增量";
    const search = (keywords: string[], options = {}) => ({name: "metric_search", args: {keywords, ...options}});
    const repeated = (id: string, term: string) => batch(id, [{...search([term]), failed: false, details: {
      kind: "analysis_catalog", status: "succeeded", execution_turn_id: request.operationId,
      repeated_candidate_page: true, no_new_evidence: true, search_pages: [{keyword: term, page: 1, page_size: 12}],
    }}]);
    const messages = repeated("first", "利润 同期");
    function propose(...calls: Parameters<typeof batch>[1]) {
      const assistant = batch("next", calls)[0];
      if (assistant?.role !== "assistant") throw new Error("缺少本轮工具选择");
      return inquiryResponse({...assistant, stopReason: "toolUse"}, request, messages).content;
    }
    expect(propose(search(["利润 同期"]))).toMatchObject([{name: "metric_search"}]);
    messages.push(...repeated("second", keyword));
    for (const args of [[keyword], [keyword + " 同期"]]) {
      expect(propose(search(args))).toMatchObject([{name: CONVERSATION_REPLY, id: conversationRouteCorrectionId(request.operationId)}]);
      expect(request.conversationReplyRecovery?.reason).toBe("route_correction");
    }
    const query = {name: "metric_query", args: {metric_refs: ["k1"]}};
    const choices = {name: CONVERSATION_REPLY, args: {reply_type: "clarification", missing: ["metric"], metric_choices: ["k1", "k2"]}};
    for (const call of [query, choices, search([keyword], {page: 2}), search([keyword], {page_size: 24}),
        search([keyword + " 税前"]), search(["利润 增量 同期"]), search([keyword, "营业收入"])]) {
      expect(propose(call)).toMatchObject([{name: call.name, arguments: call.args}]);
    }
    expect(propose(search([keyword]), query)).toHaveLength(2);
    messages.push({role: "toolResult", toolName: CONVERSATION_REPLY, toolCallId: conversationRouteCorrectionId(request.operationId),
      isError: false, content: [], timestamp: 0, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"}});
    expect(propose(search([keyword + " 同期"]))).toMatchObject([{name: "metric_search"}]);
  });

  it("完全相同的重复检索仅局部拦截，新成功批次解除原请求计数", () => {
    const args = {keywords: ["余额"], page: 1};
    const reused = {name: "metric_search", failed: false, args,
      details: {kind: "analysis_catalog", status: "succeeded", no_new_evidence: true}};
    const tools = ["metric_search", "metric_query", CONVERSATION_REPLY].map(name => ({name}));
    const messages = [...batch("reuse-one", [reused]), ...batch("reuse-two", [reused])];
    expect(inquiryPayload({tools}, messages).tools).toEqual(tools);
    expect(inquiryToolAdmission(messages, "metric_search", args)).toMatchObject({block: {terminate: false}});
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["利润"]})).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_search", {...args, page: 2})).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k1"]})).toBeUndefined();
    messages.push(...batch("new", [reused, {name: "metric_search", failed: false,
      args: {keywords: ["尚未检索的指标"]}, details: {kind: "analysis_catalog", status: "succeeded", no_new_evidence: false}}]));
    expect(inquiryPayload({tools}, messages).tools).toEqual(tools);
    expect(inquiryToolAdmission(messages, "metric_search", args)).toBeUndefined();
    messages.push(...batch("reuse-three", [reused]));
    expect(inquiryPayload({tools}, messages).tools).toEqual(tools);
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k1"]})).toBeUndefined();
  });

  it.each([0, 1])("目录复用后已有正式查询结果（%s行）仍走核验交付，并保留必要补查", (row_count) => {
    const source = {kind: "analysis_evidence", status: "succeeded", execution_turn_id: "op-1",
      run_ref: "run-current", row_count, evidence_items: []};
    const reused = {name: "metric_search", failed: false,
      details: {kind: "analysis_catalog", status: "succeeded", no_new_evidence: true}};
    const messages = [...batch("query", [{failed: false, details: source}]),
      ...batch("reuse-one", [reused]), ...batch("reuse-two", [reused])];
    const tools = ["metric_query", "analysis_answer", CONVERSATION_REPLY].map(name => ({name}));
    expect(inquiryPayload({tools}, messages).tools).toEqual([tools[0], tools[1]]);
    expect(inquiryBudgetExhausted(messages)).toBe(false);
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {answer: "部分指标未找到。"}))
      .toMatchObject({block: {terminate: false}});
    expect(inquiryToolAdmission(messages, "analysis_answer", {body: "已有结果仍需正式校验。"})).toBeUndefined();
    const next = batch("next", [{args: {metric_refs: ["k2"]}}])[0];
    if (next?.role !== "assistant") throw new Error("缺少继续调查调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k2"]})).toBeUndefined();
    expect(inquiryResponse({...next, stopReason: "toolUse"}, request, messages)).toEqual(next);
  });

  it.each(["analysis_calculate", "analysis_read", "metric_query", "metric_availability"])("连续复用相同输入先引导交付，保留新请求 %s", name => {
    const source = {kind: "analysis_evidence", status: "succeeded", execution_turn_id: "op-1",
      run_ref: "current", row_count: 1, evidence_items: []};
    const query = name === "metric_query" || name === "metric_availability";
    const args = query ? {metric_refs:["k1"], scope:"named",org_names:["甲机构"]} :
      {current_ref: "e1.v1", base_ref: "e1.v2"};
    const reused = {name, args, failed: false,
      details: {kind: query ? "inquiry_query_reuse" : "inquiry_calculation_reuse",
        status: "succeeded", no_new_evidence: true}};
    const messages = [...batch("source", [{failed:false, details:source}]), ...batch("a", [reused]), ...batch("b", [reused])];
    const repeat = batch("repeat", [reused])[0];
    const next = batch("fresh", [reused, {args:{metric_refs:["k2"]}}])[0];
    if (repeat?.role !== "assistant" || next?.role !== "assistant") throw new Error("缺少模型调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryResponse({...next, stopReason:"toolUse"}, request, messages)).toEqual(next);
    const advanced = [...messages, ...batch("new-result", [{failed:false,details:{...source,run_ref:"another"}}])];
    expect(inquiryResponse({...repeat,stopReason:"toolUse"}, request, advanced)).toEqual(repeat);
    expect(inquiryResponse({...repeat, stopReason:"toolUse"}, request, messages)?.content)
      .toMatchObject([{name:CONVERSATION_REPLY, arguments:{reply_type:"runtime_recovery"}}]);
  });

  it("局部重复计算只拒绝原输入，正常取数及修正引用仍进入工具执行", () => {
    const args = { current_ref: "e1.v1", base_ref: "e1.v2" };
    const failure = {
      name: "analysis_calculate",
      args,
      details: {
        kind: "metric_calculate",
        status: "error",
        calculation_key: "old-key",
        error_code: "ANALYSIS_CALCULATION_METRIC_MISMATCH",
      },
    };
    const messages = [...batch("first", [failure]), ...batch("second", [failure])];
    expect(inquiryBudgetExhausted(messages)).toBe(false);
    expect(inquiryToolAdmission(messages, "analysis_calculate", args)).toMatchObject({
      block: { terminate: false },
    });
    expect(inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k2"] })).toBeUndefined();
    expect(
      inquiryToolAdmission(messages, "analysis_calculate", { ...args, base_ref: "e2.v1" }),
    ).toBeUndefined();
    const tools = [{ name: "metric_query" }, { name: "analysis_calculate" }];
    expect(inquiryPayload({ tools }, messages).tools).toEqual([tools[0]]);
    const next = batch("next", [{ args: { metric_refs: ["k2"] } }])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    expect(
      inquiryResponse(
        { ...next, stopReason: "toolUse" },
        testRequestContext({} as BackendClient, new MemoryCommandBridge()),
        messages,
      ),
    ).toEqual(next);
  });


  it.each(["metric_query", "metric_availability"])("%s 省略 named 不改变重复判断或名单冲突保护", name => {
    const organizations = {mode: "replace", names: ["乙"]};
    const change = {mode: "update", base_ref: "prior", organizations};
    const args = {target_change: {...change, organizations: {...organizations, scope: "named"}}};
    const messages = [...batch("first", [{name, args}]), ...batch("second", [{name, args}])];
    expect(inquiryToolAdmission(messages, name, {target_change: change})).toHaveProperty("block");
    for (const next of [{...organizations, mode: "add"}, {...organizations, names: ["甲"]}]) {
      expect(inquiryToolAdmission(messages, name, {target_change: {...change, organizations: next}})).toBeUndefined();
    }
    const request = {operationId: "next", inquiryTargetContext: {version: 1 as const}};
    const normalize = (org_names: string[]) => normalizeInquiryArguments(name,
      {target_change: {...change, org_names}}, request, []).args.target_change;
    expect(normalize(["乙"])).not.toHaveProperty("org_names");
    expect(normalize(["甲"])).toHaveProperty("org_names", ["甲"]);
    expect(normalizeInquiryArguments(name, {...args, organizations}, request, []).args).toEqual({target_change: change});
  });
  it("恢复判断按即将执行的真实字段去重，换位置不能绕过，改日期可纠正", () => {
    const req = testRequestContext({} as BackendClient,new MemoryCommandBridge());
    req.inquiryTargetContext = {version:1,time_contract:3};
    const change = {mode:"update", base_ref:"old"};
    const time = {expression:"2025-12-31"};
    const args = {method:"observe",metric_refs:["k1"]};
    const old = ["a","b","c"].flatMap(id => batch(id,[{args:{...args,target_change:{...change,time}}}]));
    const ask = (value: typeof time) => {
      const next = batch("again", [{args:{...args, purpose:"换种表达", time:value, target_change:change}}])[0];
      if (next?.role !== "assistant") throw Error("缺少调用");
      return inquiryResponse({...next,stopReason:"toolUse"},req,old);
    };
    expect(ask(time).content).toMatchObject([{name:CONVERSATION_REPLY,arguments:{reply_type:"runtime_recovery"}}]);
    expect(ask({expression:"2025-11-30"}).content).toMatchObject([{name:"metric_query",
      arguments:{target_change:{...change, time:{expression:"2025-11-30"}}}}]);
  });

  it("第三次原输入失败不结束整轮，预算内仍能换工具和修正参数", () => {
    const messages = [...batch("first", [{}]), ...batch("second", [{}])];
    const next = batch("third", [{}])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryResponse({ ...next, stopReason: "toolUse" }, request, messages)).toEqual(next);
    expect(inquiryToolAdmission(messages, "metric_query", {})).toMatchObject({ block: { terminate: false } });
    expect(inquiryToolAdmission(messages, "metric_search", { keywords: ["余额"] })).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k1"] })).toBeUndefined();
  });

  it("同一期间换算反复未获确认，重复准入引导选择时点，恢复用尽后交付澄清", () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const args = {date: "两个时点"};
    const attempted = {name: "metric_query", args, details: {kind: "inquiry_query_error",
      status: "error", code: "ANALYSIS_DATE_UNRESOLVED", resolution_status: "needs_confirmation",
      resolution: {metadata: {reason: "period_expression_not_grounded"}}}};
    const messages = ["first", "second", "third"].flatMap(id => batch(id, [attempted]));
    expect(inquiryToolAdmission(messages, "metric_query", args)?.block.reason).toContain("period_choices");
    messages.push({role: "toolResult", toolName: CONVERSATION_REPLY, toolCallId: conversationRouteCorrectionId(request.operationId),
      isError: false, content: [], timestamp: 0, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"}});
    const next = batch("next", [attempted])[0];
    if (next?.role !== "assistant") throw new Error("缺少本轮工具选择");
    const reply = inquiryResponse({...next, stopReason: "toolUse"}, request, messages);
    expect(reply.content).toMatchObject([{name: CONVERSATION_REPLY, arguments: {reply_type: "clarification", missing: ["period"]}}]);
  });

  it("筛选未绑定且没有取数结果时交付对应原因", () => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const attempted = {name: "metric_query", args: {method: "filter"}, details: {
      kind: "inquiry_query_error", status: "error", code: "ANALYSIS_FILTER_SOURCE_REQUIRED"}};
    const messages = ["first", "second", "third"].flatMap(id => batch(id, [attempted]));
    messages.push({role: "toolResult", toolName: CONVERSATION_REPLY, toolCallId: conversationRouteCorrectionId(request.operationId),
      isError: false, content: [], timestamp: 0, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"}});
    const next = batch("next", [attempted])[0];
    if (next?.role !== "assistant") throw new Error("缺少本轮工具选择");
    inquiryResponse({...next, stopReason: "toolUse"}, request, messages);
    expect(request.conversationReplyRecovery?.reason).toBe("filter_scope");
  });

  it.each([
    {tool: "metric_query", args: {date: "待确定期间"}, code: "ANALYSIS_DATE_UNRESOLVED", evidence: false},
    {tool: "metric_availability", args: {page: 1}, code: "BACKEND_UNAVAILABLE", evidence: false},
    {tool: "analysis_chart", args: {}, code: undefined, evidence: true},
  ])("连续拒绝相同 $tool 后只纠正一次，仍允许有进展的恢复", ({tool, args, code, evidence}) => {
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const attempted = {name: tool, args, details: code ? {kind: "inquiry_query_error", status: "error", code} : undefined};
    const messages = evidence ? batch("query", [{failed: false, details: {
      kind: "analysis_evidence", status: "succeeded", execution_turn_id: request.operationId, run_ref: "checked",
    }}]) : [];
    messages.push(...batch("first", [attempted]), ...batch("second", [attempted]), ...batch("third", [attempted]));
    const propose = (calls: Parameters<typeof batch>[1]) => {
      const next = batch("next", calls)[0];
      if (next?.role !== "assistant") throw new Error("缺少本轮工具选择");
      return inquiryResponse({...next, stopReason: "toolUse"}, request, messages);
    };
    const correction = propose([attempted]);
    expect(correction.content).toMatchObject([{name: CONVERSATION_REPLY, id: conversationRouteCorrectionId(request.operationId)}]);
    expect(request.conversationReplyRecovery?.reason).toBe("route_correction");

    messages.push({role: "toolResult", toolName: CONVERSATION_REPLY, toolCallId: conversationRouteCorrectionId(request.operationId),
      isError: false, content: [], timestamp: 0, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"}});
    const fixed = {name: tool, args: {date: "2026-07-31"}};
    const mixed = propose([attempted, fixed]);
    expect(mixed.content).toMatchObject([{name: tool, arguments: args}, {name: tool, arguments: fixed.args}]);
    const reply = code === "ANALYSIS_DATE_UNRESOLVED"
      ? {name: CONVERSATION_REPLY, args: {reply_type: "clarification", missing: ["period"]}}
      : {name: "analysis_answer", args: {body: "按已核对的证据回答。"}};
    if (evidence || code === "ANALYSIS_DATE_UNRESOLVED")
      expect(propose([reply]).content).toMatchObject([{name: reply.name, arguments: reply.args}]);
    const stopped = propose([attempted]);
    if (evidence) expect(stopped.content).toMatchObject([{name: PARTIAL_ANALYSIS, arguments: {reason: "action_incomplete"}}]);
    else {
      expect(stopped.content).toMatchObject([{name: CONVERSATION_REPLY, arguments: {reply_type: "runtime_recovery"}}]);
      expect(request.conversationReplyRecovery?.reason).toBe("incomplete");
    }
  });

  it("SDK参数失败计入总预算，失败耗尽后不能用操作承诺标记回答成功", async () => {
    const messages = Array.from({ length: 16 }, (_, index) => batch(`schema-${index}`, [{}])).flat();
    const next = batch("reply", [{ name: CONVERSATION_REPLY, args: { answer: "请稍等，我将为您执行查询。" } }])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryResponse({ ...next, stopReason: "toolUse" }, request, messages).content).toEqual([{
      type: "toolCall", id: `inquiry-recovery-${request.operationId}`,
      name: CONVERSATION_REPLY, arguments: { reply_type: "runtime_recovery" },
    }]);
    const id = `inquiry-recovery-${request.operationId}`;
    expect(request.conversationReplyRecovery).toEqual({toolCallId: id, reason: "incomplete"});
    const result: unknown = await runTool(createConversationReplyTool(), {reply_type: "runtime_recovery"}, request, undefined, id);
    expect(result).toMatchObject({terminate: true, details: {answer: "本次未能完成回答，请稍后重试。"}});
  });

  it.each(["ambiguous", "missing", "not_found", "needs_confirmation"])("预算结束时%s仍允许依据真实候选澄清", (resolution_status) => {
    const messages = Array.from({ length: 15 }, (_, index) => batch(`schema-${index}`, [{}])).flat();
    messages.push(...batch("resolve", [{ details: {
      kind: "inquiry_query_error", status: "error", code: "ANALYSIS_SCOPE_UNRESOLVED", resolution_status,
    } }]));
    const next = batch("reply", [{ name: CONVERSATION_REPLY, args: { answer: "请确认需要哪家机构。" } }])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryResponse({ ...next, stopReason: "toolUse" }, request, messages)).toEqual(next);
  });

  it("预算内格式失败仍可澄清，成功目录检索后仍能解释口径", () => {
    const next = batch("reply", [{ name: CONVERSATION_REPLY, args: { answer: "请确认需要期末余额还是日均余额。" } }])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    const failed = batch("schema", [{}]);
    expect(inquiryResponse({ ...next, stopReason: "toolUse" }, request, failed)).toEqual(next);
    const catalog = Array.from({ length: 15 }, (_, index) => batch(`catalog-${index}`, [{
      name: "metric_search", failed: false, details: { kind: "analysis_catalog", status: "succeeded" },
    }])).flat();
    expect(inquiryResponse({ ...next, stopReason: "toolUse" }, request, [...failed, ...catalog])).toEqual(next);
  });

  it("已有正式回执却反复空转，纠正轮先交付。只在该轮收窄动作，缺依据仍可补查", () => {
    const tools = [{name: "analysis_answer"}, {name: "metric_query"}, {name: "analysis_read"}];
    const evidence = batch("source", [{failed: false, details: {kind: "analysis_evidence", status: "succeeded"}}]);
    const args = {metric_refs: ["k1"]};
    const stalled = [...evidence, ...batch("first", [{args}]), ...batch("second", [{args}])];
    const correcting: AgentMessage = {
      role: "toolResult", toolCallId: conversationRouteCorrectionId("op"), toolName: CONVERSATION_REPLY,
      isError: false, content: [], timestamp: 0, details: {kind: CONVERSATION_ROUTE_CORRECTION, status: "retry"},
    };
    expect(inquiryPayload({tools}, stalled).tools).toEqual(tools);
    expect(inquiryPayload({tools}, [...stalled, correcting]).tools).toEqual([tools[0]]);
    expect(inquiryPayload({tools}, [...evidence, correcting]).tools).toEqual(tools);
    const missing = batch("missing", [{name: "analysis_answer", failed: true, details: {
      validation_stage: "prerequisite", error_code: "INQUIRY_TARGET_INCOMPLETE",
    }}]);
    expect(inquiryPayload({tools}, [...stalled, correcting, ...missing]).tools).toEqual(tools);
  });

  it.each([false, true])("重复参数失败后保留修正输入，混合批=%s", (mixed) => {
    const messages = [...batch("first", [{}]), ...batch("second", [{}])];
    const next = batch("next", [...(mixed ? [{}] : []), { args: { metric_refs: ["k1"] } }])[0];
    if (next?.role !== "assistant") throw new Error("缺少下一次调用");
    expect(
      inquiryResponse(
        { ...next, stopReason: "toolUse" },
        testRequestContext({} as BackendClient, new MemoryCommandBridge()),
        messages,
      ),
    ).toEqual(next);
  });

  it.each([
    {
      name: "metric_availability",
      args: { metric_refs: ["k1"], start: "2026-01-01", end: "2026-06-30" },
      kind: "data_availability",
    },
  ])("局部重复成功回执只限制原请求：$name", ({ name, args, kind }) => {
    const result = {
      name,
      args,
      failed: false,
      details: { kind, status: "succeeded", no_new_evidence: true },
    };
    const messages = [...batch("first", [result]), ...batch("second", [result])];
    expect(inquiryToolAdmission(messages, name, args)).toMatchObject({
      block: { terminate: false },
    });
    expect(inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k1"] })).toBeUndefined();
    expect(inquiryToolAdmission(messages, name, { ...args, page: 2 })).toBeUndefined();
  });

  it.each([0, 13])("分页耗尽total=%s后仅限制相同请求，仍允许有效分页与候选取数", (total) => {
    const discovered = batch("catalog", [{ name: "metric_search", failed: false,
      args: { keywords: ["余额"], page: total ? 2 : 1 },
      details: { kind: "analysis_catalog", status: "succeeded", execution_turn_id: "op-1", search_pages: [
        { keyword: "余额", page: total ? 2 : 1, page_size: 12, total, has_more: false, exact_refs: [] },
      ] } }]);
    const repeated = (id: string, page: number, page_size: number) => batch(id, [{
      name: "metric_search", failed: false, args: { keywords: ["余额"], page, page_size },
      details: { kind: "analysis_catalog", status: "succeeded", execution_turn_id: "op-1", no_new_evidence: true },
    }]);
    const receipt = discovered.find(message => message.role === "toolResult");
    if (!receipt || receipt.role !== "toolResult") throw new Error("缺少目录回执");
    receipt.content = [{type: "text", text: JSON.stringify({results: [{keyword: "余额", page: total ? 2 : 1,
      page_size: 12, total, has_more: false, items: []}]})}];
    const messages = [...discovered, ...repeated("first", total ? 4 : 1, 12),
      ...repeated("second", total ? 4 : 1, 12)];
    expect(inquiryToolAdmission(messages, "metric_search", { keywords: ["余额", "利润"], page: 20, page_size: 30 }))
      .toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k1"] })).toBeUndefined();
    if (total) expect(inquiryToolAdmission(messages, "metric_search", { keywords: ["余额"], page: 3, page_size: 6 }))
      .toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_search", { keywords: ["余额"], page: total ? 4 : 1, page_size: 12 }))
      .toMatchObject({ block: { terminate: false } });
    expect(inquiryToolAdmission([...messages, { role: "user", content: "重新查询", timestamp: 1 }],
      "metric_search", { keywords: ["余额"], page: 20, page_size: 30 })).toBeUndefined();
  });

  it.each([0, 1])("不同关键词全复用后仍可首次查询已有候选，新组合不共用重复预算（total=%s）", (total) => {
    const pages = ["余额", "利润"].map((keyword, index) => ({ keyword, page: 1, page_size: 12,
      total, has_more: false, exact_refs: [],
      items: total ? [{code: `M${index + 1}`, name: keyword, binding_ref: `k${index + 1}`}] : [],
      related_metrics: total ? [] : [{code: "M1", name: "关联指标", binding_ref: "k1"}],
    }));
    const binding_map = { k1: "signed:M1", "code:M1": "signed:M1", k2: "signed:M2", "code:M2": "signed:M2" };
    const messages = batch("catalog", [{ name: "metric_search", failed: false,
      args: { keywords: ["余额", "利润"] },
      details: { kind: "analysis_catalog", status: "succeeded", execution_turn_id: "op-1", binding_map, search_pages: pages },
    }]);
    const receipt = messages.find(message => message.role === "toolResult");
    if (!receipt || receipt.role !== "toolResult") throw new Error("缺少目录回执");
    receipt.content = [{type: "text", text: JSON.stringify({results: pages})}];
    const reused = {name: "metric_search", failed: false,
      details: {kind: "analysis_catalog", status: "succeeded", execution_turn_id: "op-1", binding_map, no_new_evidence: true}};
    messages.push(...batch("reuse-one", [{...reused, args: {keywords: ["余额"]}}]));
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["余额", "尚未检索的指标"]})).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k1"]})).toBeUndefined();
    messages.push(...batch("reuse-two", [{...reused, args: {keywords: ["利润"]}}]));
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["利润", "余额"]})).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["余额", "尚未检索的指标"]})).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", {metric_refs: ["k1"]})).toBeUndefined();
    const next = batch("first-query", [{args: {metric_refs: ["k1"]}}])[0];
    if (next?.role !== "assistant") throw new Error("缺少首次取数调用");
    const request = testRequestContext({} as BackendClient, new MemoryCommandBridge());
    expect(inquiryResponse({...next, stopReason: "toolUse"}, request, messages)).toEqual(next);
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {answer: "未找到适用指标。"})).toBeUndefined();
    messages.push(...batch("new-binding", [{...reused, details: {...reused.details, no_new_evidence: false,
      binding_map: {...binding_map, k1: "signed:new-M1", "code:M1": "signed:new-M1"}}}]));
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["余额"]})).toBeUndefined();
  });

  it.each(["unavailable", "succeeded"])("语义推荐%s时，词法零命中不能合并不同页大小的恢复请求", (status) => {
    const page = { keyword: "余额", page: 1, page_size: 1, total: 0, has_more: false, exact_refs: [] };
    const messages = batch("catalog", [{ name: "metric_search", failed: false,
      args: { keywords: ["余额"], page_size: 1 },
      details: { kind: "analysis_catalog", status: "succeeded", search_pages: [page] } }]);
    const receipt = messages.find(message => message.role === "toolResult");
    if (!receipt || receipt.role !== "toolResult") throw new Error("缺少目录回执");
    receipt.content = [{ type: "text", text: JSON.stringify({ results: [{ ...page,
      items: [], semantic_retrieval: {status},
      semantic_suggestions: status === "succeeded" ? [{code: "S1", name: "建议", match_type: "semantic"}] : [],
    }] }) }];
    for (const pageSize of [1, 2]) messages.push(...batch(`repeat-${pageSize}`, [{
      name: "metric_search", failed: false, args: { keywords: ["余额"], page_size: pageSize },
      details: { kind: "analysis_catalog", status: "succeeded", no_new_evidence: false },
    }]));
    expect(inquiryToolAdmission(messages, "metric_search", {keywords: ["余额"], page_size: 30})).toBeUndefined();
  });

  it("缺少分页证据时不推定越界，也不合并不同页码", () => {
    const repeated = batch("first", [{ name: "metric_search", failed: false,
      args: { keywords: ["余额"], page: 4 },
      details: { kind: "analysis_catalog", status: "succeeded" },
    }]);
    const messages = [...repeated, ...batch("second", [{ name: "metric_search", failed: false,
      args: { keywords: ["余额"], page: 9 },
      details: { kind: "analysis_catalog", status: "succeeded" },
    }])];
    expect(inquiryToolAdmission(messages, "metric_search", { keywords: ["余额"], page: 20 })).toBeUndefined();
  });

  it("局部重复不能用旧校验阶段遮住新日期换算和目标修正", () => {
    const args = { target_change: { mode: "new", topic: "理财", date: "这半年" } };
    const details = {
      kind: "inquiry_query_error",
      status: "error",
      code: "ANALYSIS_DATE_UNRESOLVED",
      correction_fields: [],
      validation_stage: "target_new:date,organizations",
      target_ref: "old",
    };
    const messages = [
      ...batch("first", [{ args, details }]),
      ...batch("second", [{ args, details }]),
    ];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toHaveProperty("block");
    expect(
      inquiryToolAdmission(messages, "metric_query", {
        ...args,
        date_calendar: { start: "2026-05-01", end: "2026-10-31" },
      }),
    ).toBeUndefined();
    expect(
      inquiryToolAdmission(messages, "metric_query", {
        target_change: {
          ...args.target_change,
          organizations: { mode: "replace", scope: "named", names: ["紫金"] },
        },
      }),
    ).toBeUndefined();
  });

  it("同一输入在两个完成批次失败后局部拒绝，新的用户回合重新计算", () => {
    const args = { metric_refs: ["k1"], date: "2026-08-27" };
    const result = { args };
    const messages = [...batch("first", [result]), ...batch("second", [result, result])];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toMatchObject({
      block: { terminate: false },
    });
    expect(
      inquiryToolAdmission(
        [...messages, { role: "user", content: "新问题", timestamp: 1 }],
        "metric_query",
        args,
      ),
    ).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query")).toBeUndefined();
  });

  it("查询失败时忽略purpose变化，避免同一业务请求绕过重复保护", () => {
    const query = {
      metric_refs: ["k1"],
      method: "observe",
      date: "2026-08-27",
      target_change: {mode: "new", topic: "不良率"},
    };
    const failure = {
      kind: "inquiry_query_error",
      status: "error",
      error_code: "INQUIRY_TARGET_REQUIRED",
    };
    const messages = [
      ...batch("first", [{args: {...query, purpose: "读取两家机构不良率"}, failed: true, details: failure}]),
      ...batch("second", [{args: {...query, purpose: "比较机构不良率"}, failed: true, details: failure}]),
    ];

    expect(inquiryToolAdmission(messages, "metric_query", {
      ...query,
      purpose: "完成不良率对比",
    })).toMatchObject({block: {terminate: false}});
  });

  it("同批重复与尚未完成的批次不算两次尝试", () => {
    const args = { metric_refs: ["k1"] },
      result = { args };
    expect(
      inquiryToolAdmission(batch("parallel", [result, result, result]), "metric_query", args),
    ).toBeUndefined();
    expect(
      inquiryToolAdmission(
        [...batch("first", [result]), ...batch("pending", [result, result], 1)],
        "metric_query",
        args,
      ),
    ).toBeUndefined();
    const orphaned = batch("orphaned", [result, result]).slice(1);
    expect(inquiryToolAdmission(orphaned, "metric_query", args)).toBeUndefined();
  });

  it("来源复用不跨工具或不同实际查询合并为整题停滞", () => {
    const details = {
      kind: "inquiry_query_reuse",
      status: "succeeded",
      no_new_evidence: true,
      run_ref: "run-1",
    };
    const args = { metric_refs: ["k1"], date: "latest" };
    const query = { args, failed: false, details };
    const read = { name: "analysis_read", args: { run_ref: "run-1" }, failed: false, details };
    const messages = [...batch("query", [query]), ...batch("read", [read])];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toBeUndefined();
    const repeated = [...messages, ...batch("query-again", [query])];
    expect(inquiryToolAdmission(repeated, "metric_query", args)).toHaveProperty("block");
    expect(inquiryToolAdmission(repeated, "analysis_read", read.args)).toBeUndefined();
    expect(
      inquiryToolAdmission(repeated, "metric_query", { ...args, date: "2026-07-31" }),
    ).toBeUndefined();
  });

  it("多来源全部复用只限制原调用，缺少指标补回后解除旧计数", () => {
    const args = { metric_refs: ["k1", "k2"] };
    const result = {
      args,
      failed: false,
      details: {
        kind: "semantic_results",
        status: "succeeded",
        no_new_evidence: true,
        evidence_refs: ["e1", "e2"],
        query_progress: { requested_metric_codes: ["M1", "M2"] },
      },
    };
    const messages = [...batch("first", [result]), ...batch("repeat", [result])];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toHaveProperty("block");
    expect(inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k3"] })).toBeUndefined();
    const progress = batch("new-facts", [
      {
        failed: false,
        details: {
          kind: "semantic_results",
          status: "partial",
          results: [{ kind: "analysis_evidence", status: "succeeded", run_ref: "new" }],
        },
      },
    ]);
    expect(
      inquiryToolAdmission(
        [...messages, ...progress, ...batch("retry", [result])],
        "metric_query",
        args,
      ),
    ).toBeUndefined();
  });

  it.each(["analysis_catalog", "data_availability"])(
    "重复%s回执不重置失败计数，新查询成功才解除",
    (kind) => {
      const args = { current_ref: "e1.v1", base_ref: "e1.v2" };
      const failed = { name: "analysis_calculate", args };
      const reused = {
        name: kind === "analysis_catalog" ? "metric_search" : "metric_availability",
        args: {},
        failed: false,
        details: { kind, status: "succeeded", no_new_evidence: true },
      };
      const messages = [
        ...batch("first", [failed]),
        ...batch("reused", [reused]),
        ...batch("second", [failed]),
      ];
      expect(inquiryToolAdmission(messages, "analysis_calculate", args)).toHaveProperty("block");
      const progress = batch("progress", [
        { failed: false, details: { kind: "analysis_evidence", status: "succeeded" } },
      ]);
      expect(
        inquiryToolAdmission(
          [...messages, ...progress, ...batch("retry", [failed])],
          "analysis_calculate",
          args,
        ),
      ).toBeUndefined();
    },
  );

  it.each([
    { focus: { org_code: "A", metric_codes: ["M2"] } },
    { focus: { org_code: "B", metric_codes: ["M1"] } },
    { focus: { org_code: "A", metric_codes: ["M1"], offset: 50 } },
  ])("analysis_read保留focus实际变化，不用旧来源键遮住新页：%j", (changed) => {
    const args = { run_ref: "run-1", focus: { org_code: "A", metric_codes: ["M1"] } };
    const reused = {
      name: "analysis_read",
      args,
      failed: false,
      details: {
        kind: "inquiry_query_reuse",
        status: "succeeded",
        no_new_evidence: true,
        run_ref: "run-1",
      },
    };
    const messages = [...batch("first", [reused]), ...batch("second", [reused])];
    expect(inquiryToolAdmission(messages, "analysis_read", args)).toHaveProperty("block");
    expect(
      inquiryToolAdmission(messages, "analysis_read", { ...args, ...changed }),
    ).toBeUndefined();
  });

  it("首次focus回读的新增可见事实解除旧计数", () => {
    const args = { run_ref: "run-1" };
    const reuse = {
      name: "analysis_read",
      args,
      failed: false,
      details: { kind: "inquiry_query_reuse", status: "succeeded", no_new_evidence: true },
    };
    const messages = [
      ...batch("first", [reuse]),
      ...batch("second", [reuse]),
      ...batch("focus", [
        {
          ...reuse,
          args: { ...args, focus: { org_code: "A", metric_codes: ["M1"] } },
          details: { ...reuse.details, topic_slice_key: "new-slice" },
        },
      ]),
      ...batch("retry", [reuse]),
    ];
    expect(inquiryToolAdmission(messages, "analysis_read", args)).toBeUndefined();
  });

  it.each([
    { org_names: ["江南"] },
    { date: "2026-07-31" },
    { metric_refs: ["k2"] },
    { method: "compare", comparisons: ["yoy"] },
    { target_ref: "target-new" },
    { date_calendar: { start: "2026-01-01", end: "2026-06-30", dates: ["2026-06-30"] } },
  ])("查询实际条件改变先重新校验，不沿用旧错误阶段：%j", (changed) => {
    const args = {
      metric_refs: ["k1"],
      scope: "named",
      org_names: ["紫金"],
      date: "这半年",
      method: "observe",
    };
    const details = {
      kind: "inquiry_query_error",
      status: "error",
      code: "ANALYSIS_BINDING_INVALID",
      correction_fields: ["metric_refs"],
      target_ref: "old-target",
      validation_stage: "binding_resolution",
    };
    const messages = [
      ...batch("first", [{ args, details }]),
      ...batch("second", [{ args, details }]),
    ];
    expect(inquiryToolAdmission(messages, "metric_query", { ...args, ...changed })).toBeUndefined();
    expect(inquiryToolAdmission(messages, "metric_query", args)).toHaveProperty("block");
  });

  it.each([
    { topic: "贷款" },
    { mode: "update", base_ref: "other-target" },
    { date: "上个月" },
    { date_calendar: { start: "2026-05-01", end: "2026-10-31" } },
    { organizations: { mode: "add", scope: "named", names: ["江南"] } },
  ])("target_change完整参数变化仍可校验：%j", (changed) => {
    const target = {
      mode: "new",
      topic: "存款",
      date: "这半年",
      organizations: { mode: "replace", scope: "named", names: ["紫金"] },
    };
    const args = { target_change: target },
      details = {
        kind: "inquiry_query_error",
        status: "error",
        code: "INQUIRY_TARGET_INVALID",
        correction_fields: [],
        validation_stage: "target_new:date",
      };
    const messages = [
      ...batch("first", [{ args, details }]),
      ...batch("second", [{ args, details }]),
    ];
    expect(
      inquiryToolAdmission(messages, "metric_query", { target_change: { ...target, ...changed } }),
    ).toBeUndefined();
  });

  it("正式指标别名可归一，未知引用和重复次数不被错误折叠", () => {
    const details = {
      kind: "inquiry_query_error",
      status: "error",
      code: "ANALYSIS_BINDING_INVALID",
      binding_map: { k1: "binding-1", "code:M1": "binding-1", k2: "binding-2" },
    };
    const messages = [
      ...batch("first", [{ args: { metric_refs: ["k1", "k2"] }, details }]),
      ...batch("second", [{ args: { metric_refs: ["k2", "M1"] }, details }]),
    ];
    expect(
      inquiryToolAdmission(messages, "metric_query", { metric_refs: ["M1", "k2"] }),
    ).toHaveProperty("block");
    expect(
      inquiryToolAdmission(messages, "metric_query", { metric_refs: ["k1", "k1", "k2"] }),
    ).toBeUndefined();
    expect(
      inquiryToolAdmission(messages, "metric_query", { metric_refs: ["binding-1", "k2"] }),
    ).toBeUndefined();
    expect(
      inquiryToolAdmission(messages, "metric_query", { metric_refs: ["unknown", "k2"] }),
    ).toBeUndefined();
  });

  it("正式绑定版本变化后，旧失败不能拒绝新版本输入", () => {
    const args = { metric_refs: ["k1"] };
    const details = {
      kind: "inquiry_query_error",
      status: "error",
      binding_map: { k1: "version-1", "code:M1": "version-1" },
    };
    const messages = [
      ...batch("first", [{ args, details }]),
      ...batch("second", [{ args, details }]),
    ];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toHaveProperty("block");
    const changed = { ...details, binding_map: { k1: "version-2", "code:M1": "version-2" } };
    expect(
      inquiryToolAdmission(
        [...messages, ...batch("new-version", [{ args, details: changed }])],
        "metric_query",
        args,
      ),
    ).toBeUndefined();
    const catalog = batch("catalog", [
      {
        name: "metric_search",
        failed: false,
        details: { ...changed, kind: "analysis_catalog", status: "succeeded" },
      },
    ]);
    expect(inquiryToolAdmission([...messages, ...catalog], "metric_query", args)).toBeUndefined();
  });

  it("未知参数变化先交执行器校验，参数键顺序不产生新请求", () => {
    const args = { current_ref: "e1.v1", base_ref: "e1.v2" };
    const result = { name: "analysis_calculate", args };
    const messages = [
      ...batch("first", [result]),
      ...batch("second", [{ ...result, args: { base_ref: "e1.v2", current_ref: "e1.v1" } }]),
    ];
    expect(inquiryToolAdmission(messages, "analysis_calculate", args)).toHaveProperty("block");
    expect(
      inquiryToolAdmission(messages, "analysis_calculate", { ...args, extra: true }),
    ).toBeUndefined();
    expect(inquiryToolAdmission(messages, "analysis_calculate", null)).toBeUndefined();
  });

  it("原生null参数失败不能阻断修正输入", () => {
    const messages = batch("invalid", [{ name: "analysis_calculate" }]);
    const assistant = messages[0];
    if (assistant?.role !== "assistant") throw new Error("缺少调用");
    const call = assistant.content.find((block) => block.type === "toolCall");
    if (!call) throw new Error("缺少调用");
    Object.assign(call, { arguments: null });
    expect(
      inquiryToolAdmission(messages, "analysis_calculate", {
        current_ref: "e1.v1",
        base_ref: "e1.v2",
      }),
    ).toBeUndefined();
  });

  it("同批有成功补查时解除旧失败，下一次失败仍可修正", () => {
    const args = { metric_refs: ["k1"] },
      failed = { args };
    const messages = [
      ...batch("first", [failed]),
      ...batch("progress", [
        failed,
        { failed: false, details: { kind: "analysis_evidence", status: "succeeded" } },
        failed,
      ]),
      ...batch("retry", [failed]),
    ];
    expect(inquiryToolAdmission(messages, "metric_query", args)).toBeUndefined();
  });

  it("主题真实绑定失败只限制已重复的实际请求，允许日期换算和其他主题重验", async () => {
    const firstTopic = testLoanPlan(), secondTopic = testLoanPlan("second-plan");
    const query = createInquiryQueryTools().find((tool) => tool.name === "metric_query")!;
    const backend = new BackendClient("https://backend.test.invalid", "test-token", 100);
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("禁止实际网络访问"));
    vi.spyOn(backend, "knowledgeAnalysisPlan").mockResolvedValue({
      version: "a".repeat(64), entry: { ...firstTopic, query_policy: null },
    });
    const binding = vi.spyOn(backend, "analysisBindMetrics").mockResolvedValue({
      items: testPlanMetrics.map(metric => ({ ...metric, binding_ref: "duplicate-binding" })), missing_codes: [],
    });
    const messages: AgentMessage[] = [];
    const request = testRequestContext(backend, new MemoryCommandBridge(), {
      turnMessages: () => Promise.resolve(messages),
    });
    const topic = createTopicQueryTool(query);
    const args = { topic_id: firstTopic.id, plan_version: "a".repeat(64), scope: "named", org_names: ["org-1"], date: "这半年" };
    try {
      for (const id of ["first", "second"]) {
        const result = (await runTool(topic, args, request)) as AgentToolResult<unknown>;
        expect(result).toMatchObject({
          isError: true,
          details: { code: "ANALYSIS_BINDING_INVALID" },
        });
        messages.push(...batch(id, [{ name: "topic_query", args, details: result.details }]));
      }
      expect(inquiryToolAdmission(messages, "topic_query", args)).toHaveProperty("block");
      expect(
        inquiryToolAdmission(messages, "topic_query", { ...args, topic_id: secondTopic.id }),
      ).toBeUndefined();
      expect(
        inquiryToolAdmission(messages, "topic_query", {
          ...args,
          date_calendar: { start: "2026-05-01", end: "2026-10-31" },
        }),
      ).toBeUndefined();
    } finally {
      binding.mockRestore();
      network.mockRestore();
    }
  });

  it("参数通过后转入正文校验属于有效修正，仍保留下一次正文机会", () => {
    const messages = [
      ...batch("schema", [{ name: "analysis_answer" }]),
      ...batch("body", [
        {
          name: "analysis_answer",
          details: {
            kind: "analysis_answer",
            status: "ARGUMENT_ERROR",
            error_code: "ANALYSIS_REPORT_NUMBER",
          },
        },
      ]),
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(1);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toBeUndefined();
  });

  it("同类前置错误连续重复也会收敛，但不伪装成正文修正已耗尽", () => {
    const result = {
      name: "analysis_answer",
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        validation_stage: "prerequisite",
        error_code: "INQUIRY_TARGET_INCOMPLETE",
      },
    };
    const messages = [...batch("first", [result]), ...batch("second", [result])];
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toMatchObject({
      block: { terminate: true },
    });
  });

  it("交付失败批次调换顺序或增加同类调用不重置原有收敛保护", () => {
    const first = {
      name: "analysis_answer",
      details: {
        kind: "analysis_answer",
        status: "ARGUMENT_ERROR",
        validation_stage: "prerequisite",
        error_code: "INQUIRY_TARGET_INCOMPLETE",
      },
    };
    const second = {
      ...first,
      details: { ...first.details, error_code: "ANALYSIS_REPORT_EVIDENCE" },
    };
    const messages = [
      ...batch("first", [first, second]),
      ...batch("second", [second, first, first]),
    ];
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    expect(inquiryToolAdmission(messages, "analysis_answer")).toMatchObject({
      block: { terminate: true },
    });
  });
});

describe("调查预算关闭后的目标缺口恢复", () => {
  const source = {
    kind: "analysis_evidence",
    status: "succeeded",
    execution_turn_id: "op-1",
    run_ref: "run-current",
    org_codes: ["A"],
    tasks: [],
    evidence_items: [],
  };
  const receipt = (toolName: string, details: unknown, isError = false): AgentMessage => ({
    role: "toolResult",
    toolName,
    toolCallId: `${toolName}-receipt`,
    content: [],
    timestamp: 0,
    details,
    isError,
  });
  const missing = receipt(
    "analysis_answer",
    {
      kind: "analysis_answer",
      status: "ARGUMENT_ERROR",
      retryable: true,
      validation_stage: "prerequisite",
      error_code: "INQUIRY_TARGET_INCOMPLETE",
      target_coverage: { complete: false, covered_org_codes: ["A"], missing_org_codes: ["B"] },
    },
    true,
  );
  const queried = (count = 16): AgentMessage[] =>
    Array.from({ length: count }, (_, index) => ({
      ...receipt("metric_query", source),
      toolCallId: `query-${index}`,
    }));
  const answer: AssistantMessage & { stopReason: "toolUse" } = {
    role: "assistant",
    api: "openai-completions",
    provider: "isolated",
    model: "isolated",
    content: [
      {
        type: "toolCall",
        id: "next-answer",
        name: "analysis_answer",
        arguments: { body: "未经核验的归因。" },
      },
    ],
    timestamp: 0,
    stopReason: "toolUse",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const backend = () => new BackendClient("https://backend.test.invalid", "test-token", 100);
  const requestFor = (messages: AgentMessage[]) =>
    testRequestContext(backend(), new MemoryCommandBridge(), {
      executionFlow: "inquiry_v1",
      turnMessages: () => Promise.resolve(messages),
      answerEvidence: () => Promise.resolve([{ ref: "e1", evidence: source }]),
    });

  it.each(["本轮", "空参数", "其他轮", "来源错误", "无回显", "已收尾", "诊断空白", "空比较", "空引用",
    "空判断", "空解读", "无效元素", "先有正文", "先有比较", "非空诊断"])(
    "回答参数连续被 SDK 拒绝后，只用本轮仍可核实的数据恢复一次 %s", mode => {
      const messages: AgentMessage[] = mode === "其他轮"
        ? [receipt("metric_query",{...source, execution_turn_id:"previous"})] : queried(1);
      if (mode === "来源错误") messages.push(receipt("analysis_answer",{
        kind:"analysis_answer",status:"ARGUMENT_ERROR",error_code:"ANALYSIS_REPORT_EVIDENCE",
      },true));
      if (mode === "已收尾") messages.push(receipt(PARTIAL_ANALYSIS, undefined, true));
      for (const id of ["one", "two"]) {
        const selected = {comparisons:[{input_refs:["e1.v1", "e1.v2"]}]};
        const cases: Record<string, unknown> = {
          空参数:{}, 诊断空白:{diagnosis:["  "]}, 空比较:{comparisons:[{}]}, 无效元素:{comparisons:[null]},
          空引用:{comparisons:[{input_refs:[" "]}]}, 空判断:{interpretations:[{}]},
          空解读:{interpretations:[{comparisons:[]}]}, 非空诊断:{diagnosis:["{{e1.v1}}"]},
          先有正文:id === "one" ? {body:"{{e1.v1}}"} : {}, 先有比较:id === "one" ? selected : {},
        };
        const part = cases[mode] ?? selected;
        const args = typeof part === "object" ? {...part, unknown:id} : {unknown:id};
        messages.push({...answer, content:[{type:"toolCall", id, name:"analysis_answer", arguments:args}]},
          {role:"toolResult", toolName:"analysis_answer",toolCallId:id, timestamp:1, isError:true,
            content:[{type:"text",text:'Validation failed for tool "analysis_answer":\n  - root: must not have additional properties' +
              (mode === "无回显" ? "" : "\n\nReceived arguments:\n" + JSON.stringify(args, null, 2))}]});
      }
      expect(inquiryBudgetExhausted(messages)).toBe(true);
      const result = inquiryResponse(answer,requestFor(messages),messages);
      if (["本轮", "先有正文", "先有比较", "非空诊断"].includes(mode)) {
        expect(result.content).toMatchObject([{name:PARTIAL_ANALYSIS,arguments:{reason:"action_incomplete"}}]);
      } else expect(result.content).not.toMatchObject([{name:PARTIAL_ANALYSIS}]);
    },
  );

  it("首次目标覆盖失败后转既有部分交付，不再重交必然失败的正文", async () => {
    const messages = [...queried(), missing];
    const request = requestFor(messages);
    const response = inquiryResponse(answer, request, messages);
    expect(response.content).toEqual([
      {
        type: "toolCall",
        id: "inquiry-recovery-op-1",
        name: PARTIAL_ANALYSIS,
        arguments: { reason: "action_incomplete" },
      },
    ]);
    const call = response.content[0];
    if (call?.type !== "toolCall") throw new Error("缺少部分交付调用");
    expect(
      inquiryToolAdmission(messages, call.name, call.arguments, {
        operationId: request.operationId,
        toolCallId: call.id,
      }),
    ).toBeUndefined();
    expect(
      inquiryToolAdmission(messages, call.name, call.arguments, {
        operationId: request.operationId,
        toolCallId: "untrusted-call",
      }),
    ).toHaveProperty("block");
    const report = vi.spyOn(request.backend, "analysisReport").mockResolvedValue({
      kind: "business_report",
      status: "succeeded",
      public_answer: "甲机构余额为 100 元。",
      report: { summary: "甲机构余额为 100 元。", sections: [] },
      gaps: ["乙机构该日暂无数据。"],
    });
    try {
      const result = (await runTool(
        createPartialAnalysisTool(),
        call.arguments,
        request,
      )) as AgentToolResult<Record<string, unknown>>;
      expect(report).toHaveBeenCalledWith(
        { run_refs: ["run-current"], summary: "", sections: [], fallback: true, concise_incomplete: true },
        { signal: undefined },
      );
      expect(result).toMatchObject({
        terminate: true,
        details: {
          status: "succeeded",
          partial_analysis: true,
          fallback_reason: "action_incomplete",
        },
      });
      expect(result.details.public_answer).toContain("100 元");
      expect(result.details.public_answer).toContain("乙机构该日暂无数据");
      expect(result.details.public_answer).toContain("原问题尚未完整分析");
      expect(result.details.public_answer).not.toContain("未经核验的归因");
      const delivered = [...messages, receipt(PARTIAL_ANALYSIS, result.details)];
      expect(inquiryRecoveryAvailable(delivered, request.operationId)).toBe(false);
    } finally {
      report.mockRestore();
    }
  });

  it("预算内的目标缺口仍允许定向补查", () => {
    const messages = [...queried(2), missing];
    const request = requestFor(messages);
    const query = {
      ...answer,
      content: [
        {
          type: "toolCall" as const,
          id: "fill-gap",
          name: "metric_query",
          arguments: { org_names: ["乙机构"], metric_refs: ["k1"] },
        },
      ],
    };
    expect(inquiryResponse(query, request, messages)).toEqual(query);
    expect(
      inquiryToolAdmission(messages, "metric_query", query.content[0]?.arguments),
    ).toBeUndefined();
  });

  it.each(["ANALYSIS_REPORT_REFERENCE", "ANALYSIS_REPORT_SCOPE", "ANALYSIS_FORBIDDEN"])(
    "已有%s未解决时不得借目标缺口恢复",
    (code) => {
      const messages = [
        ...queried(),
        receipt(
          "analysis_answer",
          {
            kind: "analysis_answer",
            status: "ARGUMENT_ERROR",
            error_code: code,
          },
          true,
        ),
        missing,
      ];
      const request = requestFor(messages);
      expect(inquiryResponse(answer, request, messages).content).not.toEqual([
        expect.objectContaining({ name: PARTIAL_ANALYSIS }),
      ]);
      expect(
        inquiryToolAdmission(
          messages,
          PARTIAL_ANALYSIS,
          { reason: "action_incomplete" },
          {
            operationId: request.operationId,
            toolCallId: "inquiry-recovery-op-1",
          },
        ),
      ).toHaveProperty("block");
    },
  );

  it("只有历史读取结果时不铺开旧分析；正文错误仍走原纠错通道", () => {
    const history = Array.from({ length: 16 }, () =>
      receipt("analysis_read", {
        ...source,
        execution_turn_id: "old-op",
        result_reused: true,
      }),
    );
    expect(inquiryResponse(answer, requestFor(history), [...history, missing])).toEqual(answer);
    const invalid = [
      ...queried(),
      receipt(
        "analysis_answer",
        {
          kind: "analysis_answer",
          status: "ARGUMENT_ERROR",
          error_code: "ANALYSIS_REPORT_NUMBER",
        },
        true,
      ),
    ];
    expect(inquiryResponse(answer, requestFor(invalid), invalid)).toEqual(answer);
  });

  it.each([401, 403])("部分交付仍重新鉴权，后端%s拒绝不会输出已有数值", async (status) => {
    const messages = [...queried(), missing];
    const request = requestFor(messages);
    const response = inquiryResponse(answer, request, messages);
    const call = response.content[0];
    expect(call).toMatchObject({ type: "toolCall", name: PARTIAL_ANALYSIS });
    if (call?.type !== "toolCall") throw new Error("缺少部分交付调用");
    const report = vi
      .spyOn(request.backend, "analysisReport")
      .mockRejectedValue(new BackendApiError(status, "无权读取该结果", "ANALYSIS_FORBIDDEN"));
    try {
      await expect(
        runTool(createPartialAnalysisTool(), call.arguments, request),
      ).rejects.toMatchObject({
        status,
        code: "ANALYSIS_FORBIDDEN",
      });
    } finally {
      report.mockRestore();
    }
  });
});

it("新协议只展示可执行的目标时间字段，旧请求和局部日期不受影响", () => {
  const parameters = {
    properties: {
      target_change: {properties: {date: {}, date_calendar: {}, time: {}, selection: {}}},
      date: {}, date_calendar: {}, target_ref: {},
    },
  };
  const tools = ["metric_query", "metric_availability"].map(name => ({function: {name, parameters}}));
  const exposed = inquiryPayload({tools}, [], true, "native", {
    operationId: "op", inquiryTargetContext: {version: 1, time_contract: 3},
  });
  const expected = {target_change: {properties: {time: {}, selection: {}}}, date: {}, date_calendar: {}};
  expect(exposed.tools).toEqual(tools.map(({function: fn}) => ({
    function: {name: fn.name, parameters: {properties: expected, required: ["target_change"]}},
  })));
  expect(inquiryPayload({tools}, []).tools).toEqual(tools);
  expect(parameters.properties.target_change.properties).toHaveProperty("date");
});
