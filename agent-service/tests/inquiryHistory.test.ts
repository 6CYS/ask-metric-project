import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { BackendApiError, BackendClient } from "../src/backendClient.js";
import { selectAttributionConclusions } from "../src/inquiry/attributionQuery.js";
import { getPriorComparisonConclusions, previousOrganizationGroups } from "../src/inquiry/comparisonConclusions.js";
import { inquiryPermissionDenied, withInquiryAuthorization } from "../src/inquiry/authorization.js";
import { historySources } from "../src/historySources.js";
import { safeWorkingHistory } from "../src/semantic-task/contextMemory.js";
import { prepareInquiryHistory } from "../src/inquiry/history.js";
import { inquiryAnswerAttempts, inquiryDelivered, inquiryPayload, inquiryResponse, inquiryToolAdmission } from "../src/inquiry/runtime.js";
import { CONVERSATION_REPLY, createConversationReplyTool, previousOrganizationScope } from "../src/tools/turnContract.js";
import { catalogBindingState, restoreAnalysisDiscovery } from "../src/analysis/bindings.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";

const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 0 });
const assistant = (content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant",
  content,
  api: "openai-completions",
  provider: "isolated",
  model: "isolated",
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
});
const tool = (toolName: string, details: unknown, text = "已取得结果"): AgentMessage => ({
  role: "toolResult",
  toolCallId: toolName,
  toolName,
  content: [{ type: "text", text }],
  details,
  isError: false,
  timestamp: 0,
});
const source = {
  kind: "analysis_evidence",
  status: "succeeded",
  run_ref: "analysis:previous",
  tasks: [],
  org_codes: ["320000000"],
  org_names: ["测试银行"],
  date_selection: "latest_snapshot",
  actual_dates: ["2026-07-31", "2026-08-27"],
  metric_descriptors: [
    { code: "CORP", name: "对公活期存款余额当日数", unit: "元" },
    { code: "PERSONAL", name: "个人活期存款余额当日数", unit: "元" },
  ],
  evidence_items: [
    { type: "fact", ref: "raw.f1", metric_code: "CORP", date: "2026-07-31", value: "111111" },
    { type: "fact", ref: "raw.f2", metric_code: "PERSONAL", date: "2026-08-27", value: "222222" },
  ],
};
const prior = (): AgentMessage[] => [
  user("我行活期存款情况"),
  assistant([
    {
      type: "toolCall",
      id: "metric_search",
      name: "metric_search",
      arguments: { keywords: ["活期"] },
    },
  ]),
  tool("metric_search", { kind: "analysis_catalog", status: "succeeded" }, "目录详情".repeat(7000)),
  assistant([
    {
      type: "toolCall",
      id: "metric_query",
      name: "metric_query",
      arguments: { metric_refs: ["k1", "k2"] },
    },
  ]),
  tool("metric_query", source, "旧引用 {{e1.v1}} {{e1.v2}}"),
  assistant([
    {
      type: "toolCall",
      id: "analysis_answer",
      name: "analysis_answer",
      arguments: { body: "草稿不保留" },
    },
  ]),
  tool("analysis_answer", {
    kind: "business_report",
    status: "succeeded",
    org_codes: source.org_codes,
    tasks: [],
    public_answer: "本行个人活期与对公活期存款已分别查询，统计日期不同。",
  }),
];
function request(allowed = true) {
  const backend = {
    getTask: vi.fn((taskId: string) =>
      Promise.resolve({
        task_id: taskId,
        status: "SUCCEEDED",
        result: { result_id: "old-result" },
      }),
    ),
    resolveBusinessField: vi.fn(() => {
      if (!allowed) return Promise.reject(new BackendApiError(403, "权限变化", "FORBIDDEN"));
      return Promise.resolve({ status: "resolved", value: { codes: source.org_codes } });
    }),
  };
  return testRequestContext(backend as unknown as BackendClient, new MemoryCommandBridge());
}

describe("账号范围与指标概览", () => {
  function setup() {
    const backend = new BackendClient("https://backend.test.invalid", "test", 100);
    const orgs = vi.spyOn(backend, "orgCatalog").mockResolvedValue({items: [
      {code: "A", name: "甲行", aliases: ["甲行别名"]},
      {code: "B", name: "乙行", aliases: []},
      {code: "A", name: "甲行", aliases: []},
    ]});
    const inspect = vi.spyOn(backend, "inspectBusinessGoal").mockResolvedValue({question: "", reference_year: null, fragments: []});
    const metrics = vi.spyOn(backend, "metricCatalogOverview").mockResolvedValue({total: 7, groups: [
      {unit: "元", count: 5, examples: [{code: "M1", name: "存款余额"}]},
      {unit: "%", count: 2, examples: [{code: "M2", name: "不良贷款比率"}]},
    ]});
    const req = testRequestContext(backend, new MemoryCommandBridge(), {
      originalMessage: "我能查看哪些机构的数据？", executionFlow: "inquiry_v1",
    });
    const ask = async (reply_type: string, extra = {}) =>
      await runTool(createConversationReplyTool(), {reply_type, ...extra}, req) as {details: unknown};
    return {backend, orgs, metrics, req, ask, inspect};
  }

  it("可换算的期间先引导补正参数，有具体歧义的自然澄清仍可保留", async () => {
    const {req, ask} = setup();
    const failed = {...tool("topic_query", {kind: "inquiry_query_error", code: "ANALYSIS_DATE_UNRESOLVED",
      validation_stage: "target_date", resolution: {metadata: {reason: "unsupported_expression"}}}), isError: true} as AgentMessage;
    req.turnMessages = () => Promise.resolve([user("紫金近半年的贷款质量如何？"), failed]);
    const result = await ask("clarification", {missing: ["period"]});
    expect(result.details).toMatchObject({status: "ARGUMENT_ERROR", retryable: true});
    expect(result.details).not.toHaveProperty("answer");
    const answer = "您指的是截至上月末的六个完整月，还是包含本月？";
    expect((await ask("clarification", {missing: ["period"], answer})).details).toHaveProperty("answer", answer);
    const corrected = [user("紫金近半年的贷款质量如何？"), failed, tool(CONVERSATION_REPLY, result.details)];
    req.turnMessages = () => Promise.resolve(corrected);
    expect(inquiryAnswerAttempts(corrected)).toBe(0);
    const afterQuery = [...corrected, tool("topic_query", source),
      tool("analysis_answer", {kind: "analysis_answer", error_code: "ANALYSIS_REPORT_REFERENCE"})];
    expect(inquiryAnswerAttempts(afterQuery)).toBe(1);
    expect(inquiryToolAdmission(afterQuery, "analysis_answer", {body: "修正后的分析"})).toBeUndefined();
    expect((await ask("clarification", {missing: ["period"]})).details)
      .toMatchObject({outcome: "incomplete", error_code: "ANALYSIS_DATE_UNRESOLVED"});
  });

  it("允许带数量格式的已授权机构全称和有正式依据的口径门槛",async()=>{
    const {ask,req}=setup();
    req.orgCatalog=Promise.resolve({items:[{name:"三元银行",code:"A",aliases:[]}]});
    const input=user(req.originalMessage);
    const read=await ask("organization_scope",{org_scope:"all"});
    req.turnMessages=()=>Promise.resolve([input,tool(CONVERSATION_REPLY,read.details)]);
    expect((await ask("organization_scope",{answer:"三元银行可以查。"})).details).toHaveProperty("answer","三元银行可以查。");
    const policy="单笔金额超过50万元时按大额分类。";
    const knowledge=tool("business_knowledge_search",{kind:"business_knowledge_search",status:"ok",entries:[{text:policy}]},policy);
    req.turnMessages=()=>Promise.resolve([input,knowledge]);
    expect((await ask("business_explanation",{answer:policy})).details).toHaveProperty("answer",policy);
    expect((await ask("business_explanation",{answer:"本期余额为900万元。"})).details).toHaveProperty("status","ARGUMENT_ERROR");
  });

  it("点名未确认后改问账号清单，两次不同取证失败不应关闭有效选择，重复相同请求仍收敛", async()=>{
    const {req,ask}=setup();
    req.originalMessage="那你把清单列出来我看看";
    const reply_type="organization_scope";
    const failed=(id:string,args:Record<string,unknown>)=>[
      assistant([{type:"toolCall",name:CONVERSATION_REPLY,id,arguments:{reply_type,...args}}]),
      {...tool(CONVERSATION_REPLY,{kind:"conversation_reply",status:"ARGUMENT_ERROR",validation_stage:"prerequisite"}),
        isError:true,toolCallId:id},
    ];
    const named={org_scope:"named",org_names:["待确认行"]};
    const check={scope_operation:{operator:"contains",left:"previous_result",right:"named"},org_names:["待确认行"]};
    const action={reply_type,scope_operation:{operator:"select",left:"authorized"}};
    const prior=[user(req.originalMessage),...failed("first",named)];
    const changed=[...prior,...failed("second",check)];
    const call=assistant([{type:"toolCall",name:CONVERSATION_REPLY,id:"select",arguments:action}]);
    expect(inquiryToolAdmission(changed,CONVERSATION_REPLY,action)).toBeUndefined();
    expect(inquiryResponse({...call,stopReason:"toolUse"},req,changed).content).toEqual(call.content);
    req.turnMessages=()=>Promise.resolve(changed);
    expect((await ask(reply_type,action)).details).toMatchObject({kind:"organization_scope_read",
      history_sources:{organizationScopes:[["A","B"]]}});
    const repeated=[...prior,...failed("again",{...named,answer:"重写正文"})];
    expect(inquiryToolAdmission(repeated,CONVERSATION_REPLY,{reply_type,...named})).toMatchObject({block:{terminate:false}});
    expect(inquiryToolAdmission(repeated,CONVERSATION_REPLY,action)).toBeUndefined();
    expect(inquiryResponse({...call,stopReason:"toolUse"},req,repeated).content).toEqual(call.content);
    expect(inquiryToolAdmission(repeated,CONVERSATION_REPLY,{reply_type:"clarification",missing:["organization"]})).toBeUndefined();
    expect(inquiryToolAdmission(repeated,CONVERSATION_REPLY,{reply_type:"greeting"})).toHaveProperty("block");
  });

  it("改问紫金时历史背景不参与核实，目标仍按本轮别名解析，不能替换或遗漏本轮机构", async () => {
    const { ask, req, backend } = setup();
    req.originalMessage = "我能问紫金的贷款数据吗？";
    const name = "江苏紫金农村商业银行";
    req.orgCatalog = Promise.resolve({items: [
      {code: "A", name, aliases: ["紫金"]}, {code: "B", name: "乙行", aliases: []},
    ]});
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({
      status: "resolved", value: { codes: ["A"] }, metadata: { source_codes: ["A"] },
    });
    const args = {org_names: [name], org_context_names: ["美国银行"]};
    const read = await ask("organization_scope", args);
    expect(read.details).toMatchObject({kind: "organization_scope_read", history_sources: {organizationScopes: [["A"]]}});
    expect(resolve.mock.calls.map(call => call[1])).toEqual([[name]]);
    expect(JSON.stringify(read)).not.toContain("美国银行");
    resolve.mockResolvedValueOnce({status: "resolved", value: {codes: ["B"]}, metadata: {source_codes: ["A"]}});
    expect((await ask("organization_scope", {...args, org_names: ["乙行"]})).details).toMatchObject({status:"ARGUMENT_ERROR"});
    req.originalMessage = "乙行和紫金都能查吗？";
    resolve.mockResolvedValueOnce({status: "resolved", value: {codes: ["A"]}, metadata: {source_codes: ["B","A"]}});
    expect((await ask("organization_scope", args)).details).toMatchObject({status:"ARGUMENT_ERROR"});
  });

  it("普通澄清保留自然量词，多项正式候选保留引导，一并阻止无来源的金额和比例", async () => {
    const {ask, req} = setup();
    for (const answer of ["您想确认哪笔贷款的统计口径？", "您想确认哪一笔贷款的统计口径？", "请问统计的是一户还是一笔？"]) {
      expect((await ask("clarification", {missing:["definition"], answer})).details).toMatchObject({answer,answer_origin:"model"});
    }
    for (const answer of ["请将简称统一成机构全称。", "机构名称并非一成不变。", "能否提供一张报表？",
      "请统一成“机构全称”。", "请统一成 机构全称。", "请统一成：机构全称或代码。", "请统一成一家机构的全称。"]) {
      expect((await ask("clarification", {missing:["definition"], answer})).details)
        .toMatchObject({answer, answer_origin:"model", quantity_review:true});
    }
    for (const answer of ["贷款发放了100笔。", "贷款一万元。", "增幅为**5%**。", "发放三十笔。", "<analysis>内部信息</analysis>",
      "统一成机构全称，余额一亿元。", "一笔业务，增幅百分之一。", "一户贷款增幅一成。", "一笔，发放三十笔。"]) {
      expect((await ask("clarification", {missing:["definition"], answer})).details).not.toHaveProperty("answer",answer);
    }
    const answer = "这个问题超出了当前问数范围，我可以帮您查银行经营指标。";
    expect((await ask("out_of_scope",{answer})).details).toMatchObject({answer,answer_origin:"model"});
    restoreAnalysisDiscovery(req,[{kind:"analysis_catalog",status:"succeeded",candidate_map:[
      {code:"M1",name:"贷款余额",binding_ref:"k1"},{code:"M2",name:"贷款日均",binding_ref:"k2"},
    ]}]);
    const lead = "想看时点值还是日均值？";
    const choice = await ask("clarification",{missing:["metric"],metric_choices:["k2","k1"],answer:lead});
    expect(choice.details).toHaveProperty("answer",expect.stringContaining(lead));
    expect(choice.details).toMatchObject({clarification:{names:["贷款日均","贷款余额"]}});
    req.pendingInquiryFields = ["period"];
    const question = "您想看哪个月的贷款情况？";
    const free = {...assistant([{type:"text",text:question}]),stopReason:"stop" as const};
    const call = inquiryResponse(free,req,[user(req.originalMessage)]).content[0];
    expect(call).toMatchObject({arguments:{reply_type:"clarification",missing:["period"],answer:question}});
    const explicit={type:"toolCall" as const,id:"clarify",name:CONVERSATION_REPLY,
      arguments:{reply_type:"clarification",missing:["period"],answer:question}};
    expect(inquiryResponse({...assistant([explicit]),stopReason:"toolUse"},req,[user(req.originalMessage)]).content)
      .toEqual([explicit]);
  });

  it.each(["business_skill_read", "business_knowledge_search", "metric_search"])(
    "同批的澄清先等 %s 的依据，单独复核后仍能追问", name => {
      const {req} = setup();
      const read = {type: "toolCall" as const, id: "read", name, arguments: {name: "inquiry-analysis"}};
      const ask = {type: "toolCall" as const, id: "ask", name: CONVERSATION_REPLY,
        arguments: {reply_type: "clarification", missing: ["definition", "period"]}};
      const history = [user("找出规模不大但经营特别好的银行")];
      const result = inquiryResponse({...assistant([read, ask]), stopReason:"toolUse"}, req, history);
      expect(result.content).toEqual([read]);
      const later = [...history, result, tool(name, {kind:name, status:"ok"})];
      expect(inquiryResponse({...assistant([ask]), stopReason:"toolUse"}, req, later).content).toEqual([ask]);
      req.pendingInquiryFields = ["period"];
      expect(inquiryResponse({...assistant([ask, read]), stopReason:"toolUse"}, req, history).content)
        .toMatchObject([{name:CONVERSATION_REPLY, arguments:{missing:["period"]}}]);
    },
  );

  it("查阅新方向前不交付预写的澄清，原样重复时保留必要追问", () => {
    const {req} = setup();
    const search = (id:string, query:string) => ({type:"toolCall" as const, id,
      name:"business_knowledge_search", arguments:{query}});
    const ask = {type:"toolCall" as const, id:"ask", name:CONVERSATION_REPLY,
      arguments:{reply_type:"clarification",missing:["definition"]}};
    const first = search("read-1","盈利");
    const history = [user("经营表现如何"),assistant([first]),
      {...tool(first.name,{kind:first.name,status:"ok"}), toolCallId:first.id}];
    const another = search("read-2","资产质量");
    const review = (call:typeof first) => inquiryResponse({...assistant([ask,call]),stopReason:"toolUse"},req,history);
    expect(review(another).content).toEqual([another]);
    expect(review(search("read-3","盈利")).content).toEqual([ask]);
  });

  it.each(["clarification","capabilities"])("同批多份 %s 不消耗收到反馈之后的修订机会",reply_type=>{
    const {req}=setup();
    const draft=(id:string,answer:string)=>({type:"toolCall" as const,id,name:CONVERSATION_REPLY,
      arguments:{reply_type,answer,...(reply_type==="clarification"?{missing:["metric"]}:{})}});
    const first=draft("first","余额999元，请确认。");
    const next=draft("second","增幅5%，请确认。");
    const clean=draft("third","请问要看哪个指标？");
    const response=inquiryResponse({...assistant([first,next,clean]),stopReason:"toolUse"},req,[user(req.originalMessage)]);
    expect(response.content).toEqual([first]);
    const retry=[user(req.originalMessage),response,{...tool(CONVERSATION_REPLY,{kind:"conversation_reply",
      status:"ARGUMENT_ERROR",error_code:"CONVERSATION_VALUE"}),isError:true}];
    expect(inquiryAnswerAttempts(retry)).toBe(1);
    expect(inquiryResponse({...assistant([clean]),stopReason:"toolUse"},req,retry).content).toEqual([clean]);
  });

  it("一次直答纠正后出现新的机构入参错误，允许定向修正但不反复纠正无依据直答", () => {
    const {req} = setup();
    const free = {...assistant([{type:"text",text:"尚未确认范围。"}]), stopReason:"stop" as const};
    const initial = [user(req.originalMessage)];
    const first = inquiryResponse(free,req,initial);
    const receipt = () => ({...tool(CONVERSATION_REPLY,{kind:"inquiry_route_correction",status:"retry"}),
      toolCallId:req.conversationReplyRecovery!.toolCallId});
    const messages = [...initial,first,receipt(),
      assistant([{type:"toolCall",id:"bad",name:CONVERSATION_REPLY,arguments:{reply_type:"organization_scope",org_names:["旧称"]}}]),
      {...tool(CONVERSATION_REPLY,{kind:"conversation_reply",status:"ARGUMENT_ERROR",validation_stage:"prerequisite",retryable:true}),
        isError:true,toolCallId:"bad"}];
    const retry = inquiryResponse(free,req,messages);
    expect(req.conversationReplyRecovery?.reason).toBe("route_correction");
    expect(retry.content).not.toEqual(first.content);
    const retried = [...messages,retry,receipt()];
    expect(inquiryToolAdmission(retried,CONVERSATION_REPLY,{reply_type:"organization_scope",org_scope:"all"})).toBeUndefined();
    inquiryResponse(free,req,retried);
    expect(req.conversationReplyRecovery?.reason).toBe("incomplete");
  });

  it("纠正直答后只读了方法，允许模型确认使用说明，方法不能替代权限或核实数值", async () => {
    const {req,ask}=setup();
    req.originalMessage="为什么要把简称统一成机构全称？";
    const answer="把简称统一成机构全称，有助于区分同名机构。";
    const free={...assistant([{type:"text",text:answer}]),stopReason:"stop" as const};
    const messages:AgentMessage[]=[user(req.originalMessage)];
    req.turnMessages=()=>Promise.resolve(messages);
    const correct=async()=>{
      const call=inquiryResponse(free,req,messages);
      const recovery=req.conversationReplyRecovery!;
      expect(recovery.reason).toBe("route_correction");
      const result=await runTool(createConversationReplyTool(),{reply_type:"runtime_recovery"},req,undefined,
        recovery.toolCallId) as {details:unknown;content:{type:"text";text:string}[]};
      expect(result).toMatchObject({details:{kind:"inquiry_route_correction",no_new_evidence:true}});
      expect(result.content[0]?.text.includes("REPLY_TYPE_REQUIRED")).toBe(messages.length > 1);
      messages.push(call,{...result,role:"toolResult",toolName:CONVERSATION_REPLY,toolCallId:recovery.toolCallId,
        isError:false,timestamp:0});
      return recovery.toolCallId;
    };
    const initial=await correct();
    const method=tool("business_skill_read",{kind:"business_skill_read",status:"ok",name:"inquiry-analysis"});
    for(const failure of [{...method,isError:true},tool("business_skill_read",{kind:"business_skill_read",status:"error"})]){
      inquiryResponse(free,req,[...messages,failure]);
      expect(req.conversationReplyRecovery?.reason).toBe("incomplete");
    }
    messages.push(method);
    expect(await correct()).not.toBe(initial);
    expect(inquiryToolAdmission(messages,CONVERSATION_REPLY,{reply_type:"capabilities",answer})).toBeUndefined();
    expect((await ask("capabilities",{answer})).details).toMatchObject({answer,answer_origin:"model",quantity_review:true});
    expect((await ask("business_explanation",{answer:"余额为三亿元。"})).details).toMatchObject({status:"ARGUMENT_ERROR"});
    inquiryResponse(free,req,messages);
    expect(req.conversationReplyRecovery?.reason).toBe("method_unconfirmed");
  });

  it("重复拒绝保留本轮未执行的目标错误，不能把上一轮错误带到新提问",async()=>{
    const {req,ask}=setup();
    const failure=(id:string,details?:unknown):AgentMessage=>({role:"toolResult",toolName:"metric_query",
      toolCallId:id,content:[],isError:true,timestamp:0,details});
    const messages:AgentMessage[]=[user(req.originalMessage),
      failure("initial",{kind:"inquiry_query_error",code:"INQUIRY_TARGET_INVALID",
        resolution:{action:"correct_target_change"}}),failure("blocked")];
    req.turnMessages=()=>Promise.resolve(messages);
    req.conversationReplyRecovery={toolCallId:"tc-1",reason:"incomplete"};
    const failed=(await ask("runtime_recovery")).details;
    expect(failed).toMatchObject({outcome:"incomplete",error_code:"INQUIRY_TARGET_INVALID"});
    expect(failed).toHaveProperty("public_answer",expect.stringContaining("尚未执行"));
    messages.push(user("另一个问题"));
    req.conversationReplyRecovery={toolCallId:"tc-1",reason:"incomplete"};
    expect((await ask("runtime_recovery")).details).not.toHaveProperty("error_code","INQUIRY_TARGET_INVALID");
  });

  it("正式资料已有依据时可直接解释，仍拦截未经核实的金额", async () => {
    const {ask,req}=setup();
    const answer="日均余额按统计期间内每日余额的平均数计算。";
    const knowledge=tool("business_knowledge_search",{kind:"business_knowledge_search",status:"ok",entries:[{text:answer}]},answer);
    const messages=[user("什么是日均余额？"),knowledge];
    req.turnMessages=()=>Promise.resolve(messages);
    const free={...assistant([{type:"text",text:answer}]),stopReason:"stop" as const};
    const call=inquiryResponse(free,req,messages).content[0];
    expect(call).toMatchObject({arguments:{reply_type:"business_explanation",answer}});
    expect((await ask("business_explanation",{answer})).details).toMatchObject({answer,answer_origin:"model"});
    expect((await ask("business_explanation",{answer:"日均余额为3亿元。"})).details).toMatchObject({status:"ARGUMENT_ERROR"});
    const threshold = "单笔超过50万元属于大额。";
    const docs = tool("business_knowledge_search",{kind:"business_knowledge_search",status:"ok",entries:[{text:threshold}]},threshold);
    const unsupported = {...free,content:[{type:"text" as const,text:"本期发放贷款50万元。"}]};
    expect(inquiryResponse(unsupported,req,[user("贷款情况？"),docs]).content[0])
      .not.toMatchObject({arguments:{reply_type:"business_explanation"}});
  });

  it("先核实再交付，草稿和重复取证顺序不影响选择，指标候选不替代权限", async () => {
    const {req,backend,ask}=setup();
    req.originalMessage="我能查甲行的贷款吗？";
    vi.spyOn(backend,"resolveBusinessField").mockResolvedValueOnce({status:"resolved",value:{codes:["A"]},metadata:{source_codes:["A"]}});
    const initial=[user(req.originalMessage),tool("metric_search",{kind:"analysis_catalog",status:"succeeded",search_pages:[{exact_refs:["M1"]}]})];
    const read={type:"toolCall" as const,id:"scope",name:CONVERSATION_REPLY,
      arguments:{reply_type:"organization_scope",org_names:["甲行"]}};
    const draft={type:"toolCall" as const,id:"draft",name:CONVERSATION_REPLY,
      arguments:{reply_type:"organization_scope",answer:"甲行在可查范围内。"}};
    expect(inquiryToolAdmission(initial,CONVERSATION_REPLY,read.arguments)).toBeUndefined();
    expect(inquiryToolAdmission(initial,CONVERSATION_REPLY,draft.arguments)?.block).toBeDefined();
    const scope=await ask("organization_scope",read.arguments);
    const prepared=[...initial,tool(CONVERSATION_REPLY,scope.details)];
    req.turnMessages=()=>Promise.resolve(prepared);
    expect(inquiryToolAdmission(prepared,CONVERSATION_REPLY,draft.arguments)).toBeUndefined();
    expect((await ask("organization_scope",draft.arguments)).details).toMatchObject({answer:draft.arguments.answer});
    for(const calls of [[read,draft],[draft,read]]) {
      expect(inquiryResponse({...assistant(calls),stopReason:"toolUse"},req,initial).content).toEqual([read]);
      expect(inquiryResponse({...assistant(calls),stopReason:"toolUse"},req,prepared).content).toEqual([draft]);
    }
  });

  it("目录已核实后保留独立的口径检索，不能把后续检索调用改为固定摘要",async()=>{
    const {req,ask}=setup();
    const discovery=await ask("metric_overview");
    const messages=[user(req.originalMessage),tool(CONVERSATION_REPLY,discovery.details)];
    const name="business_knowledge_search";
    const read={type:"toolCall" as const,id:"knowledge",name,arguments:{query:"大额口径"}};
    const draft={type:"toolCall" as const,id:"answer",name:CONVERSATION_REPLY,
      arguments:{reply_type:"metric_overview",answer:"提前交付"}};
    const tools=[{name},{name:"analysis_answer"},{name:CONVERSATION_REPLY}];
    expect(inquiryPayload({tools},messages,false,"native",req).tools).toContainEqual({name});
    expect(inquiryToolAdmission(messages,name,read.arguments)).toBeUndefined();
    for (const calls of [[read],[draft,read],[read,draft]]) {
      expect(inquiryResponse({...assistant(calls),stopReason:"toolUse"},req,messages).content).toEqual([read]);
    }
    const text="单笔超过50万元属于大额。";
    const knowledge=tool(name,{kind:name,status:"ok",entries:[{text}]},text);
    const args={reply_type:"business_explanation",answer:"可查存款余额。"+text};
    const complete=[...messages,knowledge];
    req.turnMessages=()=>Promise.resolve(complete);
    const proposal={...draft,arguments:args};
    expect(inquiryResponse({...assistant([proposal]),stopReason:"toolUse"},req,complete).content).toEqual([proposal]);
    expect(inquiryToolAdmission(complete,CONVERSATION_REPLY,args)).toBeUndefined();
    expect((await ask(args.reply_type,args)).details).toMatchObject({answer:args.answer,answer_origin:"model"});
    expect((await ask(args.reply_type,{answer:"余额为80万元。"})).details).toMatchObject({status:"ARGUMENT_ERROR"});
    const suggested=tool("metric_search",{kind:"analysis_catalog",status:"succeeded",
      candidate_map:[{binding_ref:"k1",match_type:"semantic",description:text}]});
    for(const unverified of [[knowledge,...messages],[...messages,{...knowledge,isError:true}],[...messages,suggested]]) {
      req.turnMessages=()=>Promise.resolve(unverified);
      expect(inquiryToolAdmission(unverified,CONVERSATION_REPLY,args)?.block).toBeDefined();
      expect((await ask(args.reply_type,args)).details).toMatchObject({status:"ARGUMENT_ERROR"});
    }
  });

  it("正式指标的口径门槛可以引用，搜索词、建议和其他数值不构成依据",async()=>{
    const {ask,req}=setup();
    const description="单户余额50万元以下。";
    const read=tool("metric_search",{kind:"analysis_catalog",status:"succeeded",candidate_map:[
      {binding_ref:"k1",name:"小额存款",match_type:"exact",description},
      {binding_ref:"k2",match_type:"semantic",description:"60万元"},
    ]},JSON.stringify({keyword:"70万元"}));
    req.turnMessages=()=>Promise.resolve([user(req.originalMessage),read]);
    expect((await ask("business_explanation",{answer:description})).details).toHaveProperty("answer",description);
    for (const answer of ["单户余额60万元以下。","单户余额70万元以下。"])
      expect((await ask("business_explanation",{answer})).details).toHaveProperty("status","ARGUMENT_ERROR");
  });

  it("仅取得指标候选不让自由正文中的业务值作为说明直接交付",async()=>{
    const {ask,req} = setup();
    const messages = [user("想看余额"),tool("metric_search",{kind:"analysis_catalog",status:"succeeded",
      candidate_map:[{binding_ref:"k1",name:"存款余额"}]})];
    req.turnMessages=()=>Promise.resolve(messages);
    const answer = "本期余额900元，同比增长3%。";
    const free = {...assistant([{type:"text",text:answer}]),stopReason:"stop" as const};
    expect(inquiryResponse(free,req,messages).content).not.toMatchObject([{arguments:{reply_type:"business_explanation"}}]);
    expect((await ask("business_explanation",{answer})).details).toMatchObject({status:"ARGUMENT_ERROR"});
  });

  it("本轮范围就绪后可直接返回模型正文，核实失败后不能转成能力介绍",async()=>{
    const {ask,req} = setup();
    const read = await ask("organization_scope",{org_scope:"all",summary_only:true});
    const messages = [user(req.originalMessage),tool(CONVERSATION_REPLY,read.details)];
    const free = {...assistant([{type:"text",text:"2家。"}]),stopReason:"stop" as const};
    const [call] = inquiryResponse(free,req,messages).content;
    if (call?.type !== "toolCall") throw new Error("应通过交付工具返回");
    expect(call.arguments).toMatchObject({reply_type:"organization_scope",answer:"2家。"});
    req.turnMessages=()=>Promise.resolve(messages);
    expect((await ask("organization_scope",call.arguments)).details)
      .toMatchObject({answer:"2家。",answer_origin:"model",history_sources:{organizationScopes:[["A","B"]]}});
    const failures = [messages[0]!,{...tool(CONVERSATION_REPLY,{kind:"conversation_reply",validation_stage:"prerequisite"}),isError:true}];
    expect(inquiryToolAdmission(failures,CONVERSATION_REPLY,{reply_type:"capabilities"})).toHaveProperty("block");
    expect(inquiryToolAdmission(failures,CONVERSATION_REPLY,{reply_type:"organization_scope"})).toBeUndefined();
  });

  it("泛问明确选择全部，保留模型措辞，授权名单按编码去重，历史失权后不能复述", async () => {
    const {ask, req, orgs, metrics, backend} = setup();
    req.orgCatalog = backend.orgCatalog();
    const first = {org_scope: "all", answer: "你可以查{{org_list}}，共{{org_count}}家。"};
    const {details} = await ask("organization_scope", first);
    expect(details).toMatchObject({kind: "conversation_reply", status: "answered", reply_type: "organization_scope",
      answer: "你可以查甲行、乙行，共2家。", history_sources: {organizationScopes: [["A", "B"]]}});
    expect((await ask("organization_scope", {...first, answer: "可查范围为{{org_list}}。"})).details)
      .toHaveProperty("answer", "可查范围为甲行、乙行。");
    expect((await ask("organization_scope", {...first, answer: "丙行有权限。"})).details)
      .toMatchObject({kind:"organization_scope_read",history_sources:{organizationScopes:[["A","B"]]}});
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(metrics).not.toHaveBeenCalled();
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status: "resolved", value: {codes: ["A"]}});
    const history = await prepareInquiryHistory(req, [
      user(req.originalMessage), assistant([]), tool(CONVERSATION_REPLY, details), user("再列一遍"),
    ]);
    expect(JSON.stringify(history.messages)).not.toContain("乙行");
    expect(history.referenceContext).toEqual([]);
    expect(await ask("business_explanation", {answer: "未核验的业务说明"})).toMatchObject({isError: true});
  });

  it("先核实别名，再由模型组织答复，读取不占回答预算，不接受自填名单", async () => {
    const {ask, req, backend} = setup();
    req.originalMessage = "我能问甲行别名的数据吗？";
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({
      status: "resolved", value: {codes: ["A"], names: ["甲行"]}, metadata: {source_codes: ["A"]},
    });
    const read = await ask("organization_scope", {org_names: ["甲行别名"], answer: "乙行也可查。"});
    expect(resolve).toHaveBeenCalledWith("organization", ["甲行别名"], expect.anything(), undefined,
      expect.objectContaining({source_question: req.originalMessage}));
    expect(read).not.toHaveProperty("terminate", true);
    expect(read.details).toMatchObject({kind: "organization_scope_read", status: "succeeded"});
    expect(JSON.stringify(read)).not.toMatch(/乙行|甲行别名/);
    const messages = [user(req.originalMessage), tool(CONVERSATION_REPLY, read.details)];
    req.turnMessages = () => Promise.resolve(messages);
    const tools = [{name: CONVERSATION_REPLY, parameters: createConversationReplyTool().parameters}, {name: "metric_query"}];
    const payload = inquiryPayload({tools}, messages);
    expect(payload).toMatchObject({tool_choice: "auto", tools: [
      {parameters: {properties: {reply_type: {enum: ["organization_scope", "clarification", "metric_overview"]}}}}, {name: "metric_query"},
    ]});
    expect(payload.tools).not.toHaveProperty("0.parameters.properties.org_scope");
    expect(payload.tools).toHaveProperty("0.parameters.properties.summary_only");
    expect((await ask("organization_scope", {summary_only: true, answer: "可查{{org_count}}家。"})).details)
      .toHaveProperty("answer", "可查1家。");
    expect(inquiryPayload({tools}, messages, false, "auto").tool_choice).toBe("auto");
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    expect(inquiryDelivered(read.details)).toBe(false);
    const free = "甲行在您的权限范围内。要核对乙行也可以继续问。";
    expect((await ask("organization_scope", {answer:free})).details)
      .toMatchObject({answer:free, answer_origin:"model",history_sources:{organizationScopes:[["A"]]}});
    for (const draft of [{answer: "{{org_list}}，乙行也可查。"},
      {answer: "{{org_list}}，共999个机构。"}, {summary_only: true, answer: "可以查{{org_list}}。"}]) {
      expect((await ask("organization_scope", draft)).details).toMatchObject({status: "ARGUMENT_ERROR"});
    }
    const mixed = [user(req.originalMessage), tool("business_skill_read", {status: "succeeded"}), tool(CONVERSATION_REPLY, read.details)];
    for (const reply_type of ["business_explanation", "export_previous_pdf"]) {
      expect(inquiryToolAdmission(mixed, CONVERSATION_REPLY, {reply_type})).toMatchObject({block: {terminate: false}});
    }
    expect(inquiryToolAdmission(mixed, "metric_query")).toBeUndefined();
    expect(inquiryToolAdmission(mixed, CONVERSATION_REPLY, {reply_type: "organization_scope"})).toBeUndefined();
    expect((await ask("organization_scope", {answer: "甲行可以查，范围为{{org_list}}，可进一步提问。"})).details)
      .toHaveProperty("answer", "甲行可以查，范围为甲行，可进一步提问。");
    const {details} = await ask("organization_scope", {org_scope: "named", answer: "可以查{{org_list}}。你想了解哪项指标？"});
    expect(details).toMatchObject({reply_type: "organization_scope", history_sources: {organizationScopes: [["A"]]},
      answer: "可以查甲行。你想了解哪项指标？"});
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(inquiryDelivered(details)).toBe(true);
    const history = await prepareInquiryHistory(req, [...messages, assistant([]), tool(CONVERSATION_REPLY, details), user("这家呢？")]);
    expect(history.referenceContext).toMatchObject([
      {organization_sets:[{ref:"h1.result",count:1}]},
      {previous_organization_scope: {org_scope: "previous", count: 1}},
    ]);
    req.turnMessages = () => Promise.resolve(history.authorizedMessages);
    const followup = await ask("organization_scope", {org_scope: "previous"});
    expect(followup.details).toMatchObject({kind: "organization_scope_read", history_sources: {organizationScopes: [["A"]]}});
  });

  it("缺失、错选或漏选对象时不能扩大范围或确认另一家", async () => {
    const {ask, backend, req} = setup();
    req.originalMessage = "我能问甲行的数据吗？";
    const resolve = vi.spyOn(backend, "resolveBusinessField");
    expect((await ask("organization_scope")).details).toMatchObject({status: "ARGUMENT_ERROR"});
    expect(resolve).not.toHaveBeenCalled();
    resolve.mockResolvedValueOnce({status: "resolved", value: {codes: ["B"]}, metadata: {source_codes: ["A"]}});
    expect((await ask("organization_scope", {org_names: ["乙行"]})).details).toMatchObject({status: "ARGUMENT_ERROR"});
    req.originalMessage = "甲行、乙行都能查吗？";
    resolve.mockResolvedValueOnce({status: "resolved", value: {codes: ["A"]}, metadata: {source_codes: ["A","B"]}});
    expect((await ask("organization_scope", {org_names: ["甲行"]})).details).toMatchObject({status: "ARGUMENT_ERROR"});
  });

  it("区分原问中的背景与目标，允许用正式名称核实用户给出的别名", async () => {
    const {ask, req, backend} = setup();
    req.originalMessage = "我知道乙行可以查询，甲行别名呢？";
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({
      status: "resolved", value: {codes: ["A"]}, metadata: {source_codes: ["B", "A"]},
    });
    const read = await ask("organization_scope", {org_names: ["甲行"], org_context_names: ["乙行"]});
    expect(read.details).toMatchObject({kind: "organization_scope_read", history_sources: {organizationScopes: [["A"]]}});
    expect(JSON.stringify(read)).not.toContain("乙行");
  });

  it("从上轮集合中排除时，不添加本轮新增的授权机构", async () => {
    const {ask, req, backend} = setup();
    const first = await ask("organization_scope", {org_scope: "all", answer: "可查{{org_list}}。"});
    const history = [user(req.originalMessage), tool(CONVERSATION_REPLY, first.details)];
    req.originalMessage = "从上面两家中去掉甲行还剩哪家？";
    req.turnMessages = () => Promise.resolve([...history, user(req.originalMessage)]);
    req.orgCatalog = Promise.resolve({items: ["甲行", "乙行", "丙行"].map((name, index) =>
      ({code: "ABC".charAt(index), name, aliases: []}))});
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({
      status: "resolved", value: {codes: ["A"]}, metadata: {source_codes: ["A"]},
    });
    const read = await ask("organization_scope", {org_scope: "exclude_previous", org_names: ["甲行"]});
    expect(read.details).toMatchObject({kind: "organization_scope_read", history_sources: {organizationScopes: [["B"]]}});
  });

  it("按明确排除范围组织回答，不允许改回全量或复用旧轮次", async () => {
    const {ask, req, backend, inspect} = setup();
    req.originalMessage = "除了甲行，还能查哪些？";
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({
      status: "resolved", value: {codes: ["A"]}, metadata: {source_codes: ["A"]},
    });
    inspect.mockResolvedValue({question: req.originalMessage, reference_year: null,
      fragments: [{question: req.originalMessage, organizations: ["A"], calendar: {ranges: [], unresolved: []}, mentions: []}]});
    const wrong = await ask("organization_scope", {org_scope: "all", answer: "可查{{org_list}}。"});
    expect(wrong.details).toMatchObject({status: "ARGUMENT_ERROR"});
    const read = await ask("organization_scope", {org_scope: "exclude", org_names: ["甲行"]});
    const receipt = tool(CONVERSATION_REPLY, read.details);
    const corrected = [user(req.originalMessage), tool(CONVERSATION_REPLY, wrong.details), receipt];
    expect(inquiryAnswerAttempts(corrected)).toBe(0);
    req.turnMessages = () => Promise.resolve(corrected);
    const answer = "除甲行别名外，还能查{{org_list}}。";
    expect((await ask("organization_scope", {answer, org_scope: "all"})).details).toMatchObject({status: "ARGUMENT_ERROR"});
    const final = await ask("organization_scope", {answer});
    expect(final.details).toMatchObject({
      answer: "除甲行别名外，还能查乙行。", history_sources: {organizationScopes: [["B"]], excluded: ["A"]},
    });
    expect(historySources([final.details], () => { throw new Error("缺少权限来源"); }).organizationScopes)
      .toEqual([["B"], ["A"]]);
    req.originalMessage = "刚才剩下的机构能查几家？只说数量。";
    req.turnMessages = () => Promise.resolve([user("除了甲行"), receipt, tool(CONVERSATION_REPLY, final.details), user(req.originalMessage)]);
    const resolve = vi.spyOn(backend, "resolveBusinessField");
    resolve.mockResolvedValueOnce({status: "resolved", value: {codes: ["A"]}, metadata: {source_codes: []}})
      .mockResolvedValueOnce({status: "resolved", value: {codes: ["B"]}, metadata: {source_codes: []}});
    const repeated = await ask("organization_scope", {org_scope: "exclude_previous", org_names: ["甲行"], summary_only: true});
    expect(repeated.details).toMatchObject({kind: "organization_scope_read", history_sources: {organizationScopes: [["B"]]}});
    expect((await ask("organization_scope", {org_scope: "exclude_previous", org_names: ["乙行"]})).details)
      .toMatchObject({status: "ARGUMENT_ERROR"});
    req.turnMessages = () => Promise.resolve([receipt, user("换一家")]);
    expect((await ask("organization_scope", {answer})).details).toMatchObject({status: "ARGUMENT_ERROR"});
  });

  it.each(["organization_scope", "clarification"])("混合机构 %s 保留已核实身份和待补充的原称", async reply_type => {
    const {ask, backend, req} = setup();
    req.originalMessage = "远方银行和甲行别名、乙行可以问哪些数据？";
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockImplementation((_entity, raw) => Promise.resolve({
      status: "needs_confirmation", candidates: [{code: "C", value: "候选机构"}],
      metadata: {source_codes: ["A", "B"], partialMembers: {codes: ["A", "B"], names: ["甲行", "乙行"]},
        issues: [{rawValue: "远方银行", rawValueIndex: 0, reason: "needs_confirmation"}],
        members: [
          {rawValueIndex: 0, rawValue: "远方银行", status: "needs_confirmation", source_excerpt: "远方银行"},
          {rawValueIndex: 1, rawValue: raw[1], status: "resolved", code: "A", name: "甲行", match_kind: "exact", source_excerpt: "甲行别名"},
          {rawValueIndex: 2, rawValue: "乙行", status: "resolved", code: "B", name: "乙行", match_kind: "exact", source_excerpt: "乙行"},
        ]},
    }));
    for (const name of ["甲行", "甲行别名"]) {
      const read = await ask(reply_type, {org_names: ["远方银行", name, "乙行"], missing: ["organization"]});
      expect(read.details).toMatchObject({kind: "organization_check", resolution_status: "needs_confirmation",
        history_sources: {organizationScopes: [["A", "B"]]}});
      expect(read).not.toHaveProperty("isError", true);
      expect(inquiryDelivered(read.details)).toBe(false);
      expect(JSON.stringify(read)).not.toContain("候选机构");
      expect(historySources([read.details], () => { throw new Error("缺少权限来源"); }).organizationScopes)
        .toEqual([["A", "B"]]);
      const messages = [user(req.originalMessage), tool(CONVERSATION_REPLY, read.details)];
      req.turnMessages = () => Promise.resolve(messages);
      expect(inquiryAnswerAttempts(messages)).toBe(0);
      const answer = "甲行和乙行已经核实。";
      const clarification_request = "能补充一下“远方银行”的全称吗？";
      const final = await ask("clarification", {missing: ["organization"], answer, clarification_request});
      expect(final.details).toMatchObject({answer: answer + clarification_request, reply_type: "clarification",
        history_sources: {organizationScopes: [["A", "B"]]}});
      expect(previousOrganizationScope([...messages, tool(CONVERSATION_REPLY, final.details)])).toBeUndefined();
      req.turnMessages = () => Promise.resolve([]);
    }
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("部分命中时也要交代其余点名机构，允许模型标明背景，纠错仍待确认", async () => {
    const {ask, req, backend} = setup();
    const a = {rawValueIndex: 0, rawValue: "甲行", status: "resolved", code: "A", name: "甲行",
      match_kind: "exact", source_excerpt: "甲行"};
    const pending = {rawValueIndex: 1, rawValue: "远方银行", status: "not_found", source_excerpt: "远方银行"};
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({
      status: "not_found", metadata: {source_codes: ["A", "B"], partialMembers: {codes: ["A"], names: ["甲行"]},
        members: [a, pending]},
    });
    const org_names = ["甲行", "远方银行"];
    req.originalMessage = "甲行、乙行和远方银行可查吗？";
    expect((await ask("organization_scope", {org_names})).details).toMatchObject({status: "ARGUMENT_ERROR"});
    req.originalMessage = "我在乙行，甲行和远方银行可查吗？";
    const read = await ask("organization_scope", {org_names, org_context_names: ["乙行"]});
    expect(read.details).toMatchObject({kind: "organization_check", history_sources: {organizationScopes: [["A"]]}});
    req.originalMessage = "甲行、乙杭和远方银行可查吗？";
    resolve.mockResolvedValueOnce({status: "not_found", metadata: {source_codes: ["A", "B"],
      partialMembers: {codes: ["A", "B"], names: ["甲行", "乙行"]},
      members: [a, pending, {rawValueIndex: 2, rawValue: "乙杭", status: "resolved", code: "B", name: "乙行",
        match_kind: "corrected", source_excerpt: "乙杭"}]}});
    const corrected = await ask("organization_scope", {org_names: [...org_names, "乙杭"]});
    expect(corrected.details).toMatchObject({kind: "organization_check", history_sources: {organizationScopes: [["A"]]},
      pending: [{excerpt: "远方银行"}, {excerpt: "乙杭"}]});
    expect(JSON.stringify(corrected)).not.toContain("乙行");
  });

  it("待确认分行中的总行名称不算漏报，也不能把总行当作已核实机构", async () => {
    const {ask, req, backend} = setup();
    req.originalMessage = "甲行上海分行和乙行能查吗？";
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status: "not_found", metadata: {
      source_codes: ["A", "B"], pending_source_codes: ["A"], partialMembers: {codes: ["B"], names: ["乙行"]},
      members: [
        {rawValueIndex: 0, rawValue: "甲行上海分行", status: "not_found", source_excerpt: "甲行上海分行"},
        {rawValueIndex: 1, rawValue: "乙行", status: "resolved", code: "B", name: "乙行",
          match_kind: "exact", source_excerpt: "乙行"},
      ],
    }});
    const read = await ask("organization_scope", {org_names: ["甲行上海分行", "乙行"]});
    expect(read.details).toMatchObject({kind: "organization_check", history_sources: {organizationScopes: [["B"]]},
      pending: [{excerpt: "甲行上海分行"}]});
  });

  it.each(["exclude", "named"])("部分匹配的排除或只问数量不能先给名单、家数或全量结果，范围 %s", async org_scope => {
    const {ask, req, backend} = setup();
    req.originalMessage = "甲行、远方行能查多少家？";
    vi.spyOn(backend,"resolveBusinessField").mockResolvedValue({status:"not_found",metadata:{
      source_codes:["A"],partialMembers:{codes:["A"],names:["甲行"]},members:[
        {rawValueIndex:0,rawValue:"甲行",name:"甲行",code:"A",match_kind:"exact",status:"resolved",source_excerpt:"甲行"},
        {rawValueIndex:1,rawValue:"远方行",status:"not_found",source_excerpt:"远方行"},
      ]}});
    const read = await ask("organization_scope",{org_scope, org_names:["甲行","远方行"],summary_only:org_scope === "named"});
    expect(read.details).toMatchObject({kind:"organization_check",pending:[{excerpt:"远方行"}]});
    expect(JSON.stringify(read)).not.toMatch(/甲行|乙行|org_count|org_list/);
    expect(previousOrganizationScope([tool(CONVERSATION_REPLY, read.details)])).toBeUndefined();
    expect(historySources([read.details], () => { throw new Error("缺少权限来源"); }).organizationScopes)
      .toEqual([["A"]]);
  });

  it("点名追问即使只取汇总，也能区分上轮原范围和排除结果，权限变化后不泄露旧范围", async () => {
    const {ask, req, backend, orgs} = setup();
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({
      status:"resolved",value:{codes:["A"],names:["甲行"]},metadata:{source_codes:["A"]},
    });
    req.originalMessage = "2家算上甲行了吗？";
    const previous = {kind:"conversation_reply",status:"answered",reply_type:"organization_scope",
      summary_only:true,answer:"1家",history_sources:{tasks:[],organizationScopes:[["B"]],excluded:["A"],
        calculation:{operator:"difference",left:["A","B"],right:["A"]}}};
    req.turnMessages = () => Promise.resolve([user("除甲行还剩几家，只说数量"), tool(CONVERSATION_REPLY, previous),
      user(req.originalMessage)]);
    const read = async () => {
      const result = await ask("organization_scope",{org_names:["甲行"],summary_only:true});
      expect(result.details).toMatchObject({history_sources:{organizationScopes:[["A"]]}});
      const response = result as unknown as {content:{text:string}[]};
      return {facts: JSON.parse(response.content[0]!.text) as Record<string, unknown>,details:result.details};
    };
    const {facts,details} = await read();
    expect(facts).toMatchObject({count:1,membership:[
      {count:2,included_count:1,relation:"包含全部点名机构"},
      {count:1,included_count:0,relation:"不包含点名机构"},
    ]});
    expect(JSON.stringify(facts)).not.toMatch(/甲行|乙行/);
    // 下一次请求不沿用本轮已缓存的权限目录。
    delete req.orgCatalog;
    orgs.mockResolvedValueOnce({items:[{code:"A",name:"甲行",aliases:[]}]});
    expect((await read()).facts).not.toHaveProperty("membership");
    delete req.orgCatalog;
    req.turnMessages = () => Promise.resolve([user(req.originalMessage),tool(CONVERSATION_REPLY, details)]);
    const final = await ask("organization_scope",{answer:"2家包括甲行，剔除后还剩1家。"});
    for (const item of [details,final.details]) {
      expect(item).toMatchObject({history_sources:{organizationScopes:[["A"]],membership_codes:["A","B"]}});
      const history = [user(req.originalMessage),tool(CONVERSATION_REPLY,item),user("继续")];
      const check = async (allowed:string[]) => {
        resolve.mockImplementation((_,raw) => Promise.resolve({
          status:"resolved", value:{codes:raw.filter(code=>allowed.includes(code))},
        }));
        return safeWorkingHistory(testRequestContext(backend,new MemoryCommandBridge()), history);
      };
      expect(await check(["A","B"])).toEqual(history);
      expect((await check(["A"]))[1]).toMatchObject({details:undefined});
    }
  });

  it("仅统计点名的机构，自动纠错的名称先确认", async () => {
    const {ask, backend, req} = setup();
    req.originalMessage = "甲行、甲行别名一共能查几家？";
    vi.spyOn(backend, "resolveBusinessField")
      .mockResolvedValueOnce({status: "resolved", value: {codes: ["A"], names: ["甲行"]}})
      .mockResolvedValueOnce({status: "resolved", value: {codes: ["A"], names: ["甲行"]},
        metadata: {resolution_source: "corrected"}});
    const read = await ask("organization_scope", {org_names: ["甲行", "甲行别名"], summary_only: true});
    req.turnMessages = () => Promise.resolve([tool(CONVERSATION_REPLY, read.details)]);
    for (const answer of ["能查{{org_list}}。", "能查9家，共{{org_count}}家。", "共{{org_count}}家，例如甲行。",
      "共{{org_count}}{{org_count}}家。", "共-{{org_count}}家。", "共{{org_count}}家，九十九家。"]) {
      expect((await ask("organization_scope", {answer})).details).toMatchObject({status: "ARGUMENT_ERROR"});
    }
    const count = await ask("organization_scope", {answer: "可查{{org_count}}家。"});
    expect(count.details).toMatchObject({history_sources: {organizationScopes: [["A"]]}, answer: "可查1家。"});
    expect(JSON.stringify(count.details)).not.toMatch(/甲行|乙行/);
    req.turnMessages = () => Promise.resolve([]);
    req.originalMessage = "假行可以查吗？";
    const corrected = await ask("organization_scope", {org_names: ["假行"]});
    expect(corrected.details).toMatchObject({kind: "organization_check", resolution_status: "needs_confirmation"});
    expect(JSON.stringify(corrected)).not.toContain("甲行");
  });

  it("指定机构被拒时保留权限终态，阻止后续追问恢复更早的机构", async () => {
    const {req, backend} = setup();
    vi.spyOn(backend, "resolveBusinessField").mockRejectedValue(new BackendApiError(403, "拒绝", "PERMISSION_DENIED"));
    const reply = withInquiryAuthorization(createConversationReplyTool());
    for (const org_names of [["丙行"], ["甲行", "丙行"]]) {
      const {details} = await runTool(reply, {reply_type: "organization_scope", org_names}, req) as {details: unknown};
      expect(inquiryPermissionDenied(details)).toBe(true);
      expect(details).toMatchObject({history_sources: {organizationScopes: []}});
      expect(details).toHaveProperty("public_answer", expect.stringMatching(/无权|仅可查询/));
      expect(JSON.stringify(details)).not.toMatch(/甲行|乙行|丙行/);
    }
  });

  it.each([
    ["ambiguous", "那我可以问东京银行的数据吗？", "named"],
    ["ambiguous", "我可以问东京银行的数据吗？", "named"],
    ["not_found", "除东京银行外还能查哪些？", "exclude"],
    ["needs_confirmation", "东京银行能查吗？", "named"],
  ] as const)("权限咨询 %s，核实后再由模型回答 %s", async (status, question, scope) => {
    const {ask, backend, req} = setup();
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status, candidates: [{value: "甲行"}]});
    req.originalMessage = question;
    const messages = question.startsWith("那") ? [
      user("汇丰银行近期经营情况如何？"),
      tool(CONVERSATION_REPLY, {kind: "conversation_reply", status: "answered", reply_type: "clarification", missing: ["organization"]}),
    ] : [];
    messages.push(user(question));
    req.turnMessages = () => Promise.resolve(messages);
    const read = await ask("organization_scope", {org_scope: scope, org_names: ["东京银行"], answer: "无权查询。"});
    expect(read.details).toMatchObject({kind: "organization_check", operation_id: req.operationId, resolution_status: status});
    expect(inquiryDelivered(read.details)).toBe(false);
    expect(JSON.stringify(read)).not.toMatch(/无权查询。|甲行|乙行|汇丰银行/);
    messages.push(tool(CONVERSATION_REPLY, read.details));
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    expect(inquiryToolAdmission(messages, "metric_query")).toHaveProperty("block");
    const tools = [{name: CONVERSATION_REPLY, parameters: createConversationReplyTool().parameters}, {name: "metric_query"}];
    expect(inquiryPayload({tools}, messages, false, "native", req)).toMatchObject({
      tool_choice: "auto", tools: [{parameters: {properties: {reply_type: {enum: ["clarification"]}}}}],
    });
    const answer = "暂时无法确认“东京银行”指的是哪家机构。";
    const clarification_request = "请说明具体是哪家分支机构，我再核实。";
    const final = await ask("clarification", {missing: ["organization"], answer, clarification_request});
    expect(final.details).toMatchObject({kind: "conversation_reply", status: "answered", reply_type: "clarification",
      answer: answer + clarification_request});
    expect(final.details).toHaveProperty("history_sources.organizationScopes", []);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("自称只作背景时按后端认证身份核验，不把账号机构加入结果", async () => {
    const {ask, req, backend} = setup();
    req.originalMessage = "我行可以问乙行的数据吗？";
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockImplementation((_entity, raw) => {
      const [code, name] = raw[0] === "我行" ? ["A", "甲行"] as const : ["B", "乙行"] as const;
      return Promise.resolve({status: "resolved", value: {codes: [code], names: [name]},
        metadata: {source_codes: ["A", "B"], members: [{rawValueIndex: 0, rawValue: raw[0],
          status: "resolved", code, name, match_kind: "exact", source_excerpt: raw[0]}]}});
    });
    const read = await ask("organization_scope", {org_context_names: ["我行"], org_names: ["乙行"]});
    expect(read.details).toMatchObject({kind: "organization_scope_read", history_sources: {organizationScopes: [["B"]]}});
    expect(resolve.mock.calls.map(call => call[1])).toEqual([["我行"], ["乙行"]]);
    expect(JSON.stringify(read)).not.toContain("甲行");
    expect((await ask("organization_scope", {org_context_names: ["我行"], org_names: ["我行"]})).details)
      .toMatchObject({status: "ARGUMENT_ERROR"});
  });

  it("缺少上轮权限集合或背景指代不清也交给模型澄清，不假设为全部机构", async () => {
    const {ask, req, backend} = setup();
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status: "ambiguous"});
    req.originalMessage = "那我还能查哪几家？";
    const previous = await ask("organization_scope", {org_scope: "previous"});
    expect(previous.details).toMatchObject({kind: "organization_check", resolution_status: "missing"});
    expect(resolve).not.toHaveBeenCalled();
    req.originalMessage = "我知道某行可以查，甲行呢？";
    const context = await ask("organization_scope", {org_context_names: ["某行"], org_names: ["甲行"]});
    expect(context.details).toMatchObject({kind: "organization_check", resolution_status: "needs_confirmation"});
    expect(resolve.mock.calls.map(call => call[1])).toEqual([["某行"]]);
  });

  it("点名机构核实故障不冒充待确认，模型代换未核实的原称时先纠正", async () => {
    const {ask, req, backend} = setup();
    req.originalMessage = "东京银行能查吗？";
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValueOnce({status: "temporary_error"})
      .mockResolvedValueOnce({status: "ambiguous"});
    expect((await ask("organization_scope", {org_names: ["东京银行"]})).details).toMatchObject({outcome: "incomplete"});
    expect((await ask("organization_scope", {org_names: ["别家银行"]})).details).toMatchObject({status: "ARGUMENT_ERROR"});
  });

  it("解析服务不可用和目录权限变化时均不能确认有权，登录失效继续上抛", async () => {
    const {ask, backend} = setup();
    vi.spyOn(backend, "resolveBusinessField")
      .mockRejectedValueOnce(new BackendApiError(503, "暂时不可用"))
      .mockResolvedValueOnce({status: "resolved", value: {codes: ["C"], names: ["丙行"]}})
      .mockRejectedValueOnce(new BackendApiError(401, "登录失效"));
    const check = () => ask("organization_scope", {org_names: ["丙行"]});
    for (const {details} of [await check(), await check()]) {
      expect(details).toMatchObject({outcome: "incomplete"});
      expect(JSON.stringify(details)).not.toMatch(/无权|甲行|乙行|丙行/);
    }
    await expect(check()).rejects.toMatchObject({status: 401});
  });

  it("只问数量时隐藏名单，目录超过单次历史鉴权限额时保留完整权限来源", async () => {
    const {ask, orgs} = setup();
    orgs.mockResolvedValue({items: Array.from({length: 101}, (_, i) => ({code: String(i), name: "机构名称" + i, aliases: []}))});
    const {details} = await ask("organization_scope", {org_scope: "all", summary_only: true, answer: "共{{org_count}}家。"});
    expect(details).toHaveProperty("answer", expect.stringContaining("101"));
    expect(details).toHaveProperty("history_sources.organizationScopes", [
      Array.from({length: 100}, (_, i) => String(i)), ["100"],
    ]);
    expect(JSON.stringify(details)).not.toContain("机构名称");
  });

  it("无授权机构、目录临时不可用和鉴权拒绝分别处理", async () => {
    const {ask, req, orgs} = setup();
    req.orgCatalog = Promise.resolve({items: []});
    const {details} = await ask("organization_scope", {org_scope: "all", answer: "当前可查{{org_count}}家，暂无可查询机构。"});
    expect(details).toMatchObject({status: "answered"});
    expect(details).toHaveProperty("answer", expect.stringContaining("暂无"));
    req.orgCatalog = Promise.resolve({items: [], status: "temporary_error"});
    expect((await ask("organization_scope")).details).toMatchObject({outcome: "incomplete"});
    delete req.orgCatalog;
    orgs.mockRejectedValue(new BackendApiError(403, "拒绝"));
    await expect(ask("organization_scope")).rejects.toMatchObject({status: 403});
  });

  it.each(["needs_confirmation", "not_found", "ambiguous"] as const)("指标问数先核实机构，%s 时由模型组织澄清", async status => {
    const {ask, req, backend} = setup();
    req.originalMessage = "大不列颠最近的贷款质量如何？";
    const resolve = vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status, candidates: [{value: "甲行"}]});
    const search = vi.spyOn(backend, "analysisCatalog");
    const missing = ["organization"];
    const check = await ask("clarification", {missing, org_names: ["大不列颠"], answer: "代查甲行。"});
    expect(resolve).toHaveBeenCalledWith("organization", ["大不列颠"], expect.anything(), undefined,
      expect.objectContaining({source_question: req.originalMessage}));
    expect(check.details).toMatchObject({kind: "organization_check", resolution_status: status});
    expect(JSON.stringify(check)).not.toContain("甲行");
    expect(inquiryDelivered(check.details)).toBe(false);
    const messages = [user(req.originalMessage), tool(CONVERSATION_REPLY, check.details)];
    req.turnMessages = () => Promise.resolve(messages);
    expect(inquiryAnswerAttempts(messages)).toBe(0);
    const tools = [{name: CONVERSATION_REPLY, parameters: createConversationReplyTool().parameters}];
    expect(inquiryPayload({tools}, messages, false, "native", req)).toMatchObject({
      tool_choice: "auto", tools: [{parameters: {properties: {reply_type: {enum: ["clarification"]}}}}],
    });
    expect(inquiryToolAdmission(messages, CONVERSATION_REPLY, {reply_type: "business_explanation"},
      {operationId: req.operationId, toolCallId: "draft"})).toHaveProperty("block");
    const answer = "为核实近期贷款质量，能否提供所问机构的全称或编码？";
    expect((await ask("clarification", {missing, answer})).details)
      .toMatchObject({status: "answered", reply_type: "clarification", missing, answer});
    const followup = "请问您要查询的是哪家机构的贷款质量？请提供机构全称或编码。";
    expect((await ask("clarification", {missing, answer: followup})).details).toHaveProperty("answer", followup);
    const natural = "请把简称统一成机构全称，方便核对。";
    expect((await ask("clarification", {missing, answer:natural})).details)
      .toMatchObject({answer:natural,answer_origin:"model",quantity_review:true});
    for (const draft of [natural + "贷款余额一亿元。", "{{未绑定}}", "不良率达到3%吗？", "<think>分析</think>请确认？", "不良率百分之三，想查哪家？",
      "贷款余额一亿元，您想确认哪家？"]) {
      req.turnMessages = () => Promise.resolve(messages);
      const retry = await ask("clarification", {missing, answer: draft});
      expect(retry.details).toMatchObject({status: "ARGUMENT_ERROR", retryable: true});
      expect(inquiryDelivered(retry.details)).toBe(false);
      const rejected = {...tool(CONVERSATION_REPLY, retry.details), isError: true};
      req.turnMessages = () => Promise.resolve([...messages, rejected]);
      expect((await ask("clarification", {missing, answer})).details).toHaveProperty("answer", answer);
      expect((await ask("clarification", {missing, answer:natural})).details).toHaveProperty("answer", natural);
      const fallback = await ask("clarification", {missing, answer: draft});
      expect(fallback.details).toMatchObject({outcome:"incomplete",error_code:"ORG_CLARIFICATION_DRAFT"});
      expect(JSON.stringify(fallback)).not.toContain(draft);
    }
    const free = {...assistant([{type: "text", text: "未核实的正文"}]), stopReason: "stop" as const};
    expect(inquiryResponse(free, req, messages).content).toMatchObject([{arguments: {reply_type: "clarification", missing}}]);
    req.turnMessages = () => Promise.resolve([...messages, user("换个问题")]);
    expect((await ask("clarification", {missing, answer})).details).not.toHaveProperty("answer", answer);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(search).not.toHaveBeenCalled();
  });

  it("同名歧义可按本轮原称自然澄清，提及候选不改变授权集合", async () => {
    const {ask, req, backend} = setup();
    req.originalMessage = "那我可以问东京银行的数据吗？";
    req.orgCatalog = Promise.resolve({items: ["甲行", "乙行"].map(name => ({name, code: name, aliases: ["东京银行"]}))});
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status: "ambiguous"});
    const check = await ask("organization_scope", {org_names: ["东京银行"]});
    const messages = [user(req.originalMessage), tool(CONVERSATION_REPLY, check.details)];
    req.turnMessages = () => Promise.resolve(messages);
    const missing = ["organization"];
    const answer = "你说的“东京银行”可能有歧义。能否提供更详细的名称？";
    const free = {...assistant([{type: "text", text: answer}]), stopReason: "stop" as const};
    const [call] = inquiryResponse(free, req, messages).content;
    if (call?.type !== "toolCall") throw new Error("应保留机构澄清");
    expect(call.arguments).toMatchObject({missing, answer});
    expect((await ask("clarification", call.arguments)).details).toHaveProperty("answer", answer);
    const clarification_request = "目前还不能唯一定位您提到的银行。请提供完整名称或代码。";
    expect((await ask("clarification", {missing, clarification_request})).details).toHaveProperty("answer", clarification_request);
    const draft = "暂时无法区分这两家，请补充全称或编码";
    expect((await ask("clarification", {missing, answer:draft})).details)
      .toMatchObject({answer:draft, reply_type:"clarification",history_sources:{organizationScopes:[]}});
  });

  it("没提交机构原称的草稿不能当作权限结论，澄清失败只在本轮修正一次", async () => {
    const {ask, req} = setup();
    req.originalMessage = "汇丰银行近期经营情况如何？";
    const missing = ["organization"];
    const read = await ask("clarification", {missing, answer: "您没有权限。"});
    expect(read.details).toMatchObject({kind: "organization_check", resolution_status: "missing"});
    const messages = [user(req.originalMessage), tool(CONVERSATION_REPLY, read.details)];
    req.turnMessages = () => Promise.resolve(messages);
    const retry = await ask("clarification", {missing, answer: "{{未绑定}}"});
    const failed = {...tool(CONVERSATION_REPLY, retry.details), isError: true};
    req.turnMessages = () => Promise.resolve([...messages, failed]);
    const answer = "你说的“汇丰银行”具体是指哪家机构？可以补充全称或代码，我再帮你查经营情况。";
    expect((await ask("clarification", {missing, answer})).details).toHaveProperty("answer", answer);
    req.turnMessages = () => Promise.resolve([failed, ...messages]);
    expect((await ask("clarification", {missing, answer: "{{未绑定}}"})).details).toMatchObject({retryable: true});
    req.turnMessages = () => Promise.resolve([...messages, {...failed, details: {error_code: "ORG_CLARIFICATION_DRAFT", operation_id: "old"}}]);
    expect((await ask("clarification", {missing, answer: "{{未绑定}}"})).details).toMatchObject({retryable: true});
  });

  it("等待机构确认时不同批查另一家，无关空检索不能抹掉待确认状态", async () => {
    const {req, backend, ask} = setup();
    req.originalMessage = "大不列颠最近的贷款质量如何？";
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status: "needs_confirmation"});
    const missing = ["organization"];
    const args = {reply_type: "clarification", missing, org_names: ["大不列颠"]};
    const batch = {...assistant([
      {type: "toolCall", id: "query", name: "metric_query", arguments: {org_names: ["乙行"]}},
      {type: "toolCall", id: "check", name: CONVERSATION_REPLY, arguments: args},
    ]), stopReason: "toolUse" as const};
    const initial = [user(req.originalMessage)];
    expect(inquiryResponse(batch, req, initial).content).toMatchObject([{id: "check"}]);
    const check = await ask("clarification", args);
    const state = [...initial, tool(CONVERSATION_REPLY, check.details), tool("metric_search", {kind: "analysis_catalog"})];
    const tools = [{name: "metric_query"}, {name: CONVERSATION_REPLY, parameters: createConversationReplyTool().parameters}];
    expect(inquiryPayload({tools}, state, false, "native", req).tools).toMatchObject([{name: CONVERSATION_REPLY}]);
    expect(inquiryToolAdmission(state, "metric_query")).toHaveProperty("block");
    expect(inquiryToolAdmission(state, CONVERSATION_REPLY, {reply_type: "clarification", missing: ["metric"]})).toHaveProperty("block");
    expect(inquiryToolAdmission(state, CONVERSATION_REPLY, {reply_type: "clarification", missing})).toBeUndefined();
    const failure = {...tool("metric_query", {kind: "inquiry_query_error", code: "ANALYSIS_SCOPE_UNRESOLVED",
      resolution_status: "ambiguous"}), isError: true};
    expect(inquiryToolAdmission([...initial, failure], "metric_query")).toBeUndefined();
    const messages = [...initial, failure];
    req.turnMessages = () => Promise.resolve(messages);
    const retry = await ask("clarification", {missing, answer: "{{未绑定}}"});
    const rejected = {...tool(CONVERSATION_REPLY, retry.details), isError: true};
    messages.push(rejected);
    const clarification_request = "请补充您要查询的银行名称，以便继续核对。";
    expect((await ask("clarification", {missing, clarification_request})).details).toHaveProperty("answer", clarification_request);
  });

  it("核实机构只接受本轮原称，正常匹配继续查询，服务异常、撤权和登录失效各自处理", async () => {
    const {req, backend} = setup();
    req.originalMessage = "甲行别名最近的贷款质量如何？";
    const resolve = vi.spyOn(backend, "resolveBusinessField")
      .mockResolvedValueOnce({status: "resolved", value: {codes: ["A"]}})
      .mockResolvedValueOnce({status: "temporary_error"})
      .mockRejectedValueOnce(new BackendApiError(403, "拒绝", "PERMISSION_DENIED"))
      .mockRejectedValueOnce(new BackendApiError(401, "登录失效"));
    const reply = withInquiryAuthorization(createConversationReplyTool());
    const check = async (name: string) => (await runTool(reply,
      {reply_type: "clarification", missing: ["organization"], org_names: [name]}, req) as {details: unknown}).details;
    expect(await check("乙行")).toMatchObject({status: "ARGUMENT_ERROR"});
    expect(resolve).not.toHaveBeenCalled();
    const hit = await check("甲行别名");
    expect(inquiryDelivered(hit)).toBe(false);
    expect(inquiryToolAdmission([tool(CONVERSATION_REPLY, hit)], "metric_query")).toBeUndefined();
    expect(await check("甲行别名")).toMatchObject({outcome: "incomplete", error_code: "ORG_SCOPE_UNAVAILABLE"});
    expect(inquiryPermissionDenied(await check("甲行别名"))).toBe(true);
    await expect(check("甲行别名")).rejects.toMatchObject({status: 401});
  });

  it("空检索后引导使用工具，重复空页不把机构判为不存在，查询故障仍标为未完成", () => {
    const {req} = setup();
    const result = {keyword: "贷款质量", page: 1, page_size: 12, total: 0, has_more: false, items: []};
    const empty = (reused: boolean) => tool("metric_search",
      {kind: "analysis_catalog", status: "succeeded", execution_turn_id: req.operationId, reused},
      JSON.stringify({results: [result]}));
    const messages = [user("大不列颠最近的贷款质量如何？"), empty(false)];
    const tools = [{name: "metric_search"}, {name: CONVERSATION_REPLY}];
    expect(inquiryPayload({tools}, messages, false, "native", req)).toMatchObject({tool_choice: "required", tools});
    expect(inquiryPayload({tools}, messages, false, "auto", req)).toMatchObject({tool_choice: "auto"});
    const free = {...assistant([{type: "text", text: "没有来源的自由正文"}]), stopReason: "stop" as const};
    const first = inquiryResponse(free, req, messages);
    const correction = {...tool(CONVERSATION_REPLY, {kind: "inquiry_route_correction"}),
      toolCallId: req.conversationReplyRecovery!.toolCallId};
    const repeated = [...messages, first, correction, empty(true)];
    inquiryResponse(free, req, repeated);
    expect(req.conversationReplyRecovery?.reason).toBe("catalog_gap");
    const failed = {...tool("metric_query", {kind: "inquiry_query_error"}), isError: true};
    inquiryResponse(free, req, [...repeated, failed]);
    expect(req.conversationReplyRecovery?.reason).toBe("incomplete");
  });

  it("指标概览引用启用目录的数量和样例，不能将目录当成有数据或全部授权", async () => {
    const {ask, orgs, req} = setup();
    req.originalMessage = "我可以问哪些指标的数据？";
    const read = await ask("metric_overview");
    expect(read).not.toHaveProperty("terminate", true);
    req.turnMessages = () => Promise.resolve([user(req.originalMessage), tool(CONVERSATION_REPLY, read.details)]);
    const {details} = await ask("metric_overview", {answer: "可以按您关心的业务提问。{{metrics}}"});
    expect(details).toMatchObject({status: "answered", reply_type: "metric_overview"});
    expect(details).toHaveProperty("answer", expect.stringMatching(/可以按您关心的业务提问[\s\S]*7[\s\S]*存款余额[\s\S]*不良贷款比率[\s\S]*另查/));
    const summary = setup();
    const count = await summary.ask("metric_overview", {summary_only: true});
    summary.req.turnMessages = () => Promise.resolve([user("只要数量"), tool(CONVERSATION_REPLY, count.details)]);
    const result = await summary.ask("metric_overview", {answer:"{{metrics}}"});
    expect(result.details).toHaveProperty("answer", expect.stringContaining("7"));
    expect(JSON.stringify(result)).not.toContain("存款余额");
    expect(orgs).not.toHaveBeenCalled();
    const failed = setup();
    failed.metrics.mockResolvedValue({total: 3, groups: []});
    expect((await failed.ask("metric_overview")).details).toMatchObject({outcome: "incomplete"});
    failed.metrics.mockRejectedValue(new BackendApiError(401, "登录失效"));
    await expect(failed.ask("metric_overview")).rejects.toMatchObject({status: 401});
  });

  it("同批明确请求范围取证和正式查询，先读依据，取得后继续正式查询，正文不得抢答", async()=>{
    const {req,ask}=setup();
    const input={reply_type:"organization_scope",org_scope:"all",metric_request:{mode:"examples"}};
    const read={type:"toolCall" as const,id:"read",name:CONVERSATION_REPLY,arguments:input};
    const query={type:"toolCall" as const,id:"query",name:"metric_query",arguments:{metric_refs:["M1"]}};
    const search=tool("metric_search",{kind:"analysis_catalog",status:"succeeded",search_pages:[{exact_refs:["M1"]}]});
    const initial=[user(req.originalMessage),search];
    expect(inquiryToolAdmission(initial,CONVERSATION_REPLY,input)).toBeUndefined();
    for(const pair of [[read,query],[query,read]])
      expect(inquiryResponse({...assistant(pair),stopReason:"toolUse"},req,initial).content).toEqual([read]);
    const proof=await ask("organization_scope",input);
    const prepared=[...initial,tool(CONVERSATION_REPLY,proof.details)];
    expect(inquiryToolAdmission(prepared,query.name,query.arguments)).toBeUndefined();
    expect(inquiryResponse({...assistant([query,read]),stopReason:"toolUse"},req,prepared).content).toEqual([query]);
    const queried=[...prepared,tool("metric_query",source)];
    expect(inquiryToolAdmission(queried,CONVERSATION_REPLY,input)?.block).toBeDefined();
    const failed={...tool("metric_query",{kind:"inquiry_query_error",code:"ANALYSIS_EVIDENCE_INVALID"}),isError:true};
    expect(inquiryToolAdmission([...initial,failed],CONVERSATION_REPLY,input)?.block).toBeDefined();
    req.turnMessages=()=>Promise.resolve([...prepared,failed]);
    const result=await ask("metric_overview",{answer:"{{org_list}}可查。{{metrics}}"});
    expect(result.details).toMatchObject({partial:true,answer:expect.stringContaining("取数未完成") as unknown});
  });
  it("目录已读取但模型超时，保留回执并说明原因，取消及登录拒绝按原策略终止",async()=>{
    const {req,ask}=setup();
    const read=await ask("metric_overview");
    const prepared=[user(req.originalMessage),tool(CONVERSATION_REPLY,read.details)];
    req.turnMessages=()=>Promise.resolve(prepared);
    const error={...assistant([]),stopReason:"error" as const,errorMessage:"MODEL_FIRST_RESPONSE_TIMEOUT"};
    expect(inquiryResponse({...error,stopReason:"aborted"},req,prepared,true).stopReason).toBe("aborted");
    expect(inquiryResponse({...error,errorMessage:"403 forbidden"},req,prepared,true).stopReason).toBe("error");
    expect(inquiryResponse(error,req,prepared,true).content).toMatchObject([{arguments:{reply_type:"runtime_recovery"}}]);
    const recovered=await runTool(createConversationReplyTool(),{reply_type:"runtime_recovery"},req,undefined,
      req.conversationReplyRecovery!.toolCallId) as {details:unknown};
    expect(recovered.details).toMatchObject({outcome:"incomplete",public_answer:expect.stringContaining("超时") as unknown});
    expect(JSON.stringify(recovered.details)).not.toContain("存款余额");
    expect(JSON.stringify(prepared)).toContain("存款余额");
  });
  it("同批的草稿不能在核实前交付", () => {
    const {req} = setup();
    const next = {...assistant([
      {type: "toolCall", id: "check", name: CONVERSATION_REPLY, arguments: {reply_type: "organization_scope", org_names: ["甲行"]}},
      {type: "toolCall", id: "draft", name: CONVERSATION_REPLY, arguments: {reply_type: "organization_scope", answer: "未核实"}},
    ]), stopReason: "toolUse" as const};
    expect(inquiryResponse(next, req, []).content).toMatchObject([{id: "check"}]);
  });

  it.each(["organization_scope", "metric_overview"])("同批 %s 不能抢在真实查询前结束问数", reply_type => {
    const {req} = setup();
    const next = {...assistant([
      {type: "toolCall", id: "reply", name: CONVERSATION_REPLY, arguments: {reply_type}},
      {type: "toolCall", id: "query", name: "metric_query", arguments: {metric_refs: ["M1"]}},
    ]), stopReason: "toolUse" as const};
    expect(inquiryResponse(next, req, []).content).toMatchObject([{name: "metric_query"}]);
  });

  it.each(["no_result", "catalog_unavailable"] as const)("恢复时 %s 如实标记未完成", async reason => {
    const {ask, req} = setup();
    req.conversationReplyRecovery = {reason, toolCallId: "tc-1"};
    expect((await ask("runtime_recovery")).details).toMatchObject({kind: "runtime_delivery", outcome: "incomplete"});
  });

  it("区分指标检索服务异常和正常检索无匹配", async () => {
    const {ask, req} = setup();
    req.turnMessages = () => Promise.resolve([{...tool("metric_search", {
      kind: "inquiry_query_error", code: "ANALYSIS_CATALOG_UNAVAILABLE",
    }), isError: true}]);
    expect((await ask("catalog_gap")).details).toMatchObject({outcome: "incomplete"});
    req.turnMessages = () => Promise.resolve([tool("metric_search", {kind: "analysis_catalog", status: "succeeded"})]);
    expect((await ask("catalog_gap")).details).toMatchObject({kind: "conversation_reply", status: "answered"});
  });
});

describe("inquiry 历史问答投影", () => {
  it.each([
    ["测试分行。", true],
    ["乙行。", true],
    ["测试分行，乙行", true],
    ["测试分行和乙行", true],
    ["和兴行", true],
    ["A", true],
    ["。", false],
    ["测试分行，按最新一期", false],
    ["乙行 2026年8月末", false],
    ["改查乙行的贷款余额", false],
    ["不查了", false],
  ] as const)("分步澄清仅承接相邻轮次且本次只补机构：%s", async (input, wait) => {
    const req = request();
    req.originalMessage = input;
    req.inquiryTargetContext = {version: 1, time_contract: 3};
    req.orgCatalog = Promise.resolve({items: [
      {code: "A", name: "测试分行", aliases: []},
      {code: "B", name: "测试乙行", aliases: ["乙行"]},
      {code: "C", name: "和兴行", aliases: []},
    ]});
    const reply = createConversationReplyTool();
    const prior = await runTool(reply, {reply_type: "clarification", missing: ["organization", "period"]}, req) as {details: unknown};
    const previous = [user("查余额，我先给机构，再给日期。"), assistant([]), tool(CONVERSATION_REPLY, prior.details)];
    const proposed = {...assistant([{type: "toolCall", name: "metric_search", id: "search",
      arguments: {keywords: ["余额"]}}]), stopReason: "toolUse" as const};
    await prepareInquiryHistory(req, [...previous, user(input)]);
    const decision = inquiryResponse(proposed, req, [user(input)]);
    if (!wait) {
      expect(decision.content).toEqual(proposed.content);
      return;
    }
    const call = decision.content[0];
    if (call?.type !== "toolCall") throw new Error("未收到澄清调用");
    expect(call.name).toBe(CONVERSATION_REPLY);
    const result = await runTool(reply, call.arguments, req) as {details: {answer: string}};
    expect(result.details).toMatchObject({reply_type: "clarification", missing: ["period"]});
    expect(result.details.answer).not.toContain("机构");
    await prepareInquiryHistory(req, [...previous, user("取消"), assistant([]), user(input)]);
    expect(inquiryResponse(proposed, req, [user(input)]).content).toEqual(proposed.content);
  });
  it("补充原回答时能定位正文实际引用的查询，排除仅查过的结果", async () => {
    const unused = {...source, run_ref: "analysis:unused", evidence_items: [{...source.evidence_items[0], ref: "other.f1"}]};
    const messages = [
      user("存款余额是多少？"), assistant([]),
      tool("metric_query", unused), tool("metric_query", source),
      tool("analysis_answer", {
        kind: "business_report", status: "succeeded", public_answer: "个人存款余额已查得。",
        org_codes: source.org_codes, tasks: [],
        run_refs: ["analysis:unused", "analysis:previous"],
        report: {body_evidence: [{paragraph: 1, evidence_refs: ["raw.f2"]}]},
      }),
      user("把刚才的回答补充上同比。"),
    ];
    const history = await prepareInquiryHistory(request(), messages);
    expect(history.referenceContext[0]?.sources).toHaveLength(2);
    expect(history.referenceContext[0]?.answer_source_refs).toEqual(["analysis:previous"]);
  });

  it.each(["filter", "observe"])("只向本轮提供已授权且被上轮引用的%s分组，保留单独的查询全集", async method => {
    const day = "2026-07-31";
    const facts = ["A", "B"].map((org_code, i) => ({
      ...source.evidence_items[0], ref: "v" + i, org_code, org_name: org_code + "行", type: "fact",
    }));
    const receipt = {
      ...source, org_codes: ["A", "B"], org_names: ["A行", "B行"], actual_dates: [day],
      plan: {steps: [{method}]},
      evidence_items: [...facts, {ref: "s", type: "observation", judgment_kind: "filter", date: day}],
      ...(method === "filter" ? {observations: [{
        type: "filter", ref: "s", date: day, count: 1, matched_org_codes: ["A"], text: "满足条件的机构为A行。",
      }]} : {verified_findings: {direction_groups: [{
        date: day, period: "yoy", input_refs: ["v0", "v1"], groups: [
          {directions: {CORP: "减少"}, org_codes: ["A"], count: 1},
          {directions: {CORP: "增加"}, org_codes: ["B"], count: 1},
        ],
      }]}}),
    };
    const req = request();
    vi.spyOn(req.backend, "resolveBusinessField").mockImplementation((_field, codes) =>
      Promise.resolve({status: "resolved", value: {codes}}));
    const refs = [method === "filter" ? "s" : "v0"];
    const history = async (context = req) => (await prepareInquiryHistory(context, [
      user("哪些机构下降了"), assistant([]), tool("metric_query", receipt),
      tool("analysis_answer", {kind: "business_report", status: "succeeded", public_answer: "有一家。",
        org_codes: receipt.org_codes, tasks: [], run_refs: [receipt.run_ref],
        report: {body_evidence: [{paragraph: 1, evidence_refs: refs}]}}), user("这些机构的存款呢"),
    ])).referenceContext[0];
    const choices = (await history())?.answer_groups;
    expect(choices).toMatchObject([{date: day, count: 1}]);
    expect(choices).toHaveProperty("0.group_ref", [...previousOrganizationGroups(req).keys()][0]);
    expect([...previousOrganizationGroups(req).values()]).toEqual([["A"]]);
    expect((await history(request(false)))?.answer_groups).toBeUndefined();
    if ("observations" in receipt) {
      for (const item of receipt.observations)
        Object.assign(item, {matched_org_codes: [], count: 0, count_text: "零家符合。"});
      expect((await history())?.answer_groups).toEqual([{date: day, count: 0, condition: "零家符合。"}]);
      expect(previousOrganizationGroups(req).size).toBe(0);
    }
    refs.length = 0;
    expect((await history())?.answer_groups).toBeUndefined();
    expect(previousOrganizationGroups(req).size).toBe(0);
  });

  function comparedOrganizations() {
    const result = (code: string, name: string) => ({
      ...source, run_ref: "run-" + code, org_codes: [code], org_names: [name],
      inquiry_scope: {codes: [code], names: [name]},
      plan: {steps: [{method: "observe"}]},
      evidence_items: source.evidence_items.map(fact => ({
        ...fact, ref: code + fact.ref, org_code: code, org_name: name,
      })),
    });
    const current = result("B", "乙行"), prior = result("A", "甲行");
    const report = {
      kind: "business_report", status: "succeeded", public_answer: "甲行与乙行的存款比较。",
      tasks: [], org_codes: ["B", "A"], run_refs: ["run-B", "run-A"],
      report: {body_evidence: [{paragraph: 1, evidence_refs: ["Braw.f1", "Araw.f1", "Araw.f2"]}]},
    };
    const req = request();
    vi.spyOn(req.backend, "resolveBusinessField").mockImplementation((_field, codes) =>
      Promise.resolve({status: "resolved", value: {codes}}));
    const history = async (context = req) => (await prepareInquiryHistory(context, [
      user("和乙行对比"), assistant([]), tool("topic_query", current),
      tool("analysis_read", prior), tool("analysis_answer", report), user("再加上丙行"),
    ])).referenceContext[0];
    return {history, current, prior, report};
  }

  it("引用新查和回读两家时分别标明可选对象与来源，同一机构的多个指标只列一次", async () => {
    const {history, prior} = comparedOrganizations();
    prior.org_codes.push("D");
    prior.org_names.push("丁行");
    prior.evidence_items.push(...prior.evidence_items.map(fact => ({
      ...fact, org_code: "D", org_name: "丁行", ref: "unused." + fact.ref,
    })));
    expect((await history())?.answer_organizations).toEqual([
      {org_code: "B", org_name: "乙行", run_refs: ["run-B"]},
      {org_code: "A", org_name: "甲行", run_refs: ["run-A"]},
    ]);
    expect((await history(request(false)))?.answer_organizations).toBeUndefined();
  });

  it.each([
    {plan: {steps: [{method: "ranking"}]}},
    {plan: {steps: [{method: "filter"}]}},
    {inquiry_scope: {scope: {kind: "authorized_cohort", cohort: "rural_commercial_banks"}}},
    {inquiry_scope_role: "reference"},
    {inquiry_summary_only: true},
  ])("回读的集合、参考或仅汇总来源不扩大具名对象 %j", async excluded => {
    const {history, prior, report} = comparedOrganizations();
    Object.assign(prior, excluded);
    expect((await history())?.answer_organizations).toEqual([
      {org_code: "B", org_name: "乙行", run_refs: ["run-B"]},
    ]);
    Object.assign(report, {inquiry_summary_only: true});
    expect((await history())?.answer_organizations).toBeUndefined();
  });

  it.each(["coded", "legacy-distinct", "legacy-ambiguous"])(
    "同名机构和同名指标的比较基期不会混入另一项现期（%s）", async (mode) => {
      const recent = "2026-09-30", earlier = "2026-08-31";
      const entries = [
        {metric_code: "M", org_code: "A", date: recent, role: "分析时点", value: "500"},
        {metric_code: "M", org_code: "B", date: earlier, role: "分析时点", value: "300"},
        {metric_code: "M", org_code: "A", date: earlier, role: "比较基期", value: "200"},
        {metric_code: "N", org_code: "B", date: earlier, role: "比较基期", value: "100"},
      ];
      const details = {...source, org_codes: ["A", "B"], org_names: ["同名行", "同名行"],
        actual_dates: [earlier, recent], metric_descriptors: [{code: "M", name: "余额"}, {code: "N", name: "余额"}],
        evidence_items: entries.map(({metric_code, org_code, date, value}, index) => ({
          type: "fact", ref: "f" + index, metric_name: "余额", org_name: "同名行", metric_code, org_code, date,
          display: mode === "legacy-distinct" ? value : "100",
        })),
        rows: entries.map(({metric_code, org_code, date, role, value}) => ({
          metric_name: "余额", org_name: "同名行", stat_date: date, value_role: role,
          metric_value: mode === "legacy-distinct" ? value : "100",
          ...(mode === "coded" ? {metric_code, org_code} : {}),
        })),
      };
      const messages = prior().map(message => message.role === "toolResult" && message.toolName === "metric_query"
        ? {...message, details} : message);
      const context = request();
      vi.spyOn(context.backend, "resolveBusinessField").mockImplementation((_field, codes) =>
        Promise.resolve({status: "resolved", value: {codes}}));
      const history = await prepareInquiryHistory(context, [...messages, user("沿用各自日期")]);
      expect(history.referenceContext[0]).toMatchObject({sources: [{observed_periods: [
        {metric_code: "M", org_codes: ["A"], dates: [recent]},
        ...(mode === "legacy-ambiguous" ? [] : [{metric_code: "M", org_codes: ["B"], dates: [earlier]}]),
      ]}]});
    },
  );

  it("同一指标不同机构的实际日期保留对应关系，相同日期合并机构", async () => {
    const details = {
      ...source,
      org_codes: ["A", "B", "C"],
      org_names: ["甲行", "乙行", "丙行"],
      metric_descriptors: [{ code: "M1", name: "余额", unit: "元" }],
      evidence_items: [
        {
          type: "fact",
          ref: "a",
          metric_code: "M1",
          org_code: "A",
          date: "2026-08-27",
          value: "123456",
        },
        {
          type: "fact",
          ref: "b",
          metric_code: "M1",
          org_code: "B",
          date: "2026-07-31",
          value: "234567",
        },
        {
          type: "fact",
          ref: "c",
          metric_code: "M1",
          org_code: "C",
          date: "2026-08-27",
          value: "345678",
        },
      ],
    };
    const messages = prior().map((message) =>
      message.role === "toolResult" && message.toolName === "metric_query"
        ? { ...message, details }
        : message,
    );
    const context = request();
    vi.spyOn(context.backend, "resolveBusinessField").mockImplementation((_field, codes) =>
      Promise.resolve({
        status: "resolved",
        value: { codes },
      }),
    );
    const result = await prepareInquiryHistory(context, [...messages, user("甲行同比呢")]);
    expect(result.referenceContext[0]).toMatchObject({
      sources: [
        {
          observed_periods: [
            { metric_code: "M1", org_codes: ["A", "C"], dates: ["2026-08-27"] },
            { metric_code: "M1", org_codes: ["B"], dates: ["2026-07-31"] },
          ],
        },
      ],
    });
    expect(JSON.stringify(result.referenceContext)).not.toMatch(/123456|234567|345678/);
  });

  it.each([false, true])("旧查询仅完整事实恢复机构与日期对应关系（截断=%s）", async (truncated) => {
    const payload = {
      task_id: "old-task",
      fact_count: truncated ? 5 : 2,
      facts_truncated: truncated,
      query_evidence: { logical_dsl: { metrics: ["M1"], orgs: ["A", "B"] } },
      facts: [
        { metric_code: "M1", org_code: "A", date: "2026-08-27", value: "12345" },
        { metric_code: "M1", org_code: "B", date: "2026-07-31", value: "23456" },
      ],
    };
    const messages = [
      user("查余额"),
      assistant([{ type: "toolCall", id: "old", name: "metric_query_structured", arguments: {} }]),
      tool(
        "metric_query_structured",
        { kind: "metric_query_structured", status: "succeeded", task_id: "old-task" },
        JSON.stringify(payload),
      ),
      user("甲行同比呢"),
    ];
    const result = await prepareInquiryHistory(request(), messages);
    expect(result.referenceContext[0]).toMatchObject({
      sources: [
        {
          observed_periods: truncated
            ? []
            : [
                { metric_code: "M1", org_codes: ["A"], dates: ["2026-08-27"] },
                { metric_code: "M1", org_codes: ["B"], dates: ["2026-07-31"] },
              ],
        },
      ],
    });
  });

  it("机构日期对应过多时受摘要预算限制并明确标注截断", async () => {
    const details = {
      ...source,
      metric_descriptors: [],
      evidence_items: Array.from({ length: 129 }, (_, index) => ({
        type: "fact",
        ref: `v${index}`,
        metric_code: `M${index}`,
        org_code: source.org_codes[0],
        date: "2026-08-27",
      })),
    };
    const messages = prior().map((message) =>
      message.role === "toolResult" && message.toolName === "metric_query"
        ? { ...message, details }
        : message,
    );
    const result = await prepareInquiryHistory(request(), [...messages, user("继续看看")]);
    const sources = result.referenceContext[0]?.sources as Array<Record<string, unknown>>;
    expect(sources[0]?.observed_periods).toHaveLength(128);
    expect(sources[0]?.observed_periods_truncated).toBe(true);
  });

  it.each([false, true])(
    "旧查询无DSL时仅从完整事实提供机构与日期（截断=%s）",
    async (truncated) => {
      const payload = {
        task_id: "old-task",
        status: "succeeded",
        fact_count: truncated ? 20 : 1,
        facts_truncated: truncated,
        facts: [{ metric_code: "M1", org_code: "3215", date: "2026-05-31", value: "98765" }],
      };
      const messages = [
        user("查一下余额"),
        assistant([
          { type: "toolCall", id: "old", name: "metric_query_structured", arguments: {} },
        ]),
        tool(
          "metric_query_structured",
          {
            kind: "metric_query_structured",
            status: "succeeded",
            task_id: "old-task",
            result_id: "old-result",
          },
          JSON.stringify(payload),
        ),
        user("去年呢"),
      ];
      const result = await prepareInquiryHistory(request(), messages);
      const sources = (result.referenceContext[0]?.sources as Array<Record<string, unknown>>) ?? [];
      expect(sources).toHaveLength(1);
      if (truncated) {
        expect(sources[0]).toMatchObject({ conditions_unconfirmed: true });
        expect(sources[0]).not.toHaveProperty("organizations");
      } else
        expect(sources[0]).toMatchObject({
          organizations: [{ code: "3215" }],
          metrics: [{ code: "M1", dates: ["2026-05-31"] }],
        });
      expect(JSON.stringify(result.referenceContext)).not.toContain("98765");
    },
  );

  it("历史保留授权集合的语义，追问可继续选择集合而不是截取一批机构", async () => {
    const scope = { kind: "authorized_cohort", cohort: "rural_commercial_banks" };
    const messages = prior().map((message) =>
      message.role === "toolResult" && message.toolName === "metric_query"
        ? {
            ...message,
            details: {
              ...source,
              inquiry_scope: {
                codes: source.org_codes,
                names: source.org_names,
                scope,
                scope_fingerprint: "old-scope-fingerprint",
              },
            },
          }
        : message,
    );
    const result = await prepareInquiryHistory(request(), [...messages, user("去年呢")]);
    expect(result.referenceContext[0]).toMatchObject({ sources: [{ organization_scope: scope }] });
    expect(JSON.stringify(result.referenceContext)).not.toContain("old-scope-fingerprint");
  });
  it("历史助手正文不混入内部来源条件，避免被追问回答照抄", async () => {
    const result = await prepareInquiryHistory(request(), [...prior(), user("实话实说哪个好一点")]);
    const answers = result.messages.filter((message) => message.role === "assistant");
    expect(answers).toHaveLength(1);
    expect(answers[0]?.content).toEqual([
      { type: "text", text: "本行个人活期与对公活期存款已分别查询，统计日期不同。" },
    ]);
    expect(result.referenceContext).toEqual([
      expect.objectContaining({
        question: "我行活期存款情况",
        sources: [expect.objectContaining({ run_ref: "analysis:previous" })],
      }),
    ]);
  });
  it("大目录不挤掉上一轮问题、最终回答及每个指标的实际日期", async () => {
    const messages = [...prior(), user("江南的呢？")],
      before = structuredClone(messages);
    const result = await prepareInquiryHistory(request(), messages);
    expect(result.messages.map((item) => item.role)).toEqual(["user", "assistant", "user"]);
    expect(result.messages[0]).toBe(messages[0]);
    const text = JSON.stringify(result.messages);
    expect(text).toContain("我行活期存款情况");
    expect(text).toContain("本行个人活期与对公活期存款已分别查询");
    const references = JSON.stringify(result.referenceContext);
    expect(references).toContain("analysis:previous");
    expect(references).toContain("CORP");
    expect(references).toContain("2026-07-31");
    expect(references).toContain("PERSONAL");
    expect(references).toContain("2026-08-27");
    expect(text + references).not.toMatch(/目录详情|草稿不保留|e1\.v|111111|222222/);
    expect(result.authorizedMessages).toEqual(messages);
    expect(messages).toEqual(before);
  });
  it("当前轮原样保留全部工具调用和回执，不产生额外用户消息", async () => {
    const current = [
      user("江南的呢？"),
      assistant([{ type: "toolCall", id: "query", name: "metric_query", arguments: {} }]),
      { ...tool("metric_query", source), toolCallId: "query" },
    ];
    const result = await prepareInquiryHistory(request(), [...prior(), ...current]);
    expect(result.messages.slice(-current.length)).toEqual(current);
    current.forEach((message, index) =>
      expect(result.messages.at(-current.length + index)).toBe(message),
    );
    expect(result.messages.filter((item) => item.role === "user")).toHaveLength(2);
  });
  it("撤权后不传旧回答、来源、指标或日期，保留历史不可用说明", async () => {
    const result = await prepareInquiryHistory(request(false), [...prior(), user("江南的呢？")]);
    const text = JSON.stringify(result.messages);
    expect(text).toContain("历史证据当前不可访问");
    expect(text).not.toMatch(/本行个人活期|analysis:previous|CORP|PERSONAL|2026-07-31|2026-08-27/);
    expect(result.referenceContext).toEqual([]);
    expect(
      result.authorizedMessages
        .filter((item) => item.role === "toolResult")
        .every((item) => item.details === undefined),
    ).toBe(true);
  });
  it("只发送最近三个历史回合，完整保留当前回合", async () => {
    const messages = Array.from({ length: 5 }, (_, index) => [
      user(`旧问题${index}`),
      assistant([{ type: "text", text: `回答${index}` }]),
    ]).flat();
    const result = await prepareInquiryHistory(request(), [...messages, user("当前问题")]);
    expect(
      result.messages.filter((item) => item.role === "user").map((item) => item.content),
    ).toEqual(["旧问题2", "旧问题3", "旧问题4", "当前问题"]);
  });
  it("重新鉴权服务失败时不回退到未经核验的历史", async () => {
    const context = request();
    vi.spyOn(context.backend, "resolveBusinessField").mockRejectedValue(
      new BackendApiError(503, "不可用", "UNAVAILABLE"),
    );
    await expect(
      prepareInquiryHistory(context, [...prior(), user("江南的呢？")]),
    ).rejects.toMatchObject({ status: 503 });
  });
  it("未经交付校验的助手草稿即使机构仍有权限也不进入历史正文", async () => {
    const messages = [
      user("查余额"),
      assistant([{ type: "text", text: "未经核验的数值99999亿元" }]),
      user("江南的呢？"),
    ];
    const result = await prepareInquiryHistory(request(), messages);
    expect(JSON.stringify(result.messages)).not.toContain("99999");
    expect(JSON.stringify(result.messages)).toContain("上一轮未完成可交付的回答");
  });
  it("同一指标比较基期不混入追问的实际分析日期", async () => {
    const compared = {
      ...source,
      actual_dates: ["2026-08-27"],
      metric_descriptors: [source.metric_descriptors[1]],
      rows: [
        {
          metric_name: "个人活期存款余额当日数",
          org_name: "测试银行",
          stat_date: "2026-08-27",
          value_role: "分析时点",
        },
        {
          metric_name: "个人活期存款余额当日数",
          org_name: "测试银行",
          stat_date: "2026-07-31",
          value_role: "比较基期",
        },
      ],
      evidence_items: ["2026-08-27", "2026-07-31"].map((date) => ({
        type: "fact",
        metric_code: "PERSONAL",
        metric_name: "个人活期存款余额当日数",
        org_name: "测试银行",
        date,
      })),
      plan: { steps: [{ method: "compare", comparisons: ["mom"] }] },
    };
    const messages = prior().map((message) =>
      message.role === "toolResult" && message.toolName === "metric_query"
        ? { ...message, details: compared }
        : message,
    );
    const result = await prepareInquiryHistory(request(), [...messages, user("江南的呢？")]);
    const text = JSON.stringify(result.referenceContext);
    expect(text).toContain("2026-08-27");
    expect(text).not.toContain("2026-07-31");
    expect(text).toContain("mom");
    expect(result.referenceContext[0]).toMatchObject({
      sources: [
        {
          observed_periods: [
            { metric_code: "PERSONAL", org_codes: source.org_codes, dates: ["2026-08-27"] },
          ],
        },
      ],
    });
  });
  it.each([false, true])(
    "旧查询按实际 DSL 保留全部指标和机构，不从截断样例恢复范围（截断=%s）",
    async (truncated) => {
      const old = {
        kind: "metric_query_structured",
        status: "succeeded",
        task_id: "old-task",
        result_id: "old-result",
        public_answer: "此前已查询活期存款。",
        rows: [{ metric_code: "CORP", org_code: "320000000", metric_value: "99999" }],
      };
      const payload = {
        task_id: "old-task",
        result_id: "old-result",
        query_evidence: {
          logical_dsl: {
            metrics: ["CORP", "PERSONAL"],
            orgs: ["320000000", "320100000"],
            time: { preset: "latest" },
          },
          query_dates: { complete: false, actual_dates: ["2026-07-31", "2026-08-27"] },
        },
        facts: source.evidence_items.map((item, index) => ({
          metric_code: item.metric_code,
          org_code: ["320000000", "320100000"][index],
          date: item.date,
          value: "99999",
        })),
        fact_count: 2,
        facts_truncated: truncated,
      };
      const messages = [
        user("我行活期存款情况"),
        assistant([
          { type: "toolCall", id: "old", name: "metric_query_structured", arguments: {} },
        ]),
        tool("metric_query_structured", old, JSON.stringify(payload)),
        user("江南的呢？"),
      ];
      const result = await prepareInquiryHistory(request(), messages),
        text = JSON.stringify(result.referenceContext);
      expect(text).toContain("CORP");
      expect(text).toContain("PERSONAL");
      expect(text).toContain("320100000");
      expect(text).not.toContain("99999");
      if (truncated) {
        expect(text).not.toContain("2026-07-31");
        expect(text).toContain("actual_dates_unconfirmed");
      } else {
        expect(text).toContain("2026-07-31");
        expect(text).toContain("2026-08-27");
      }
    },
  );
  it("截断旧回执的全局日期不能冒充每个机构的已确认日期", async () => {
    const payload = {
      task_id: "old-task",
      fact_count: 20,
      facts_truncated: true,
      facts: [],
      query_evidence: {
        logical_dsl: { metrics: ["M1"], orgs: ["A", "B"] },
        query_dates: { complete: true, actual_dates: ["2026-08-27"] },
      },
    };
    const messages = [
      user("查余额"),
      assistant([{ type: "text", text: "旧回答" }]),
      tool(
        "metric_query_structured",
        { kind: "metric_query_structured", status: "succeeded", task_id: "old-task" },
        JSON.stringify(payload),
      ),
      user("继续对比"),
    ];
    const result = await prepareInquiryHistory(request(), messages);
    expect(result.referenceContext[0]).toMatchObject({
      sources: [
        {
          metrics: [{ code: "M1", dates: [] }],
          actual_dates_unconfirmed: true,
        },
      ],
    });
  });
});

describe("历史压缩保留已查询指标的一跳关系导航", () => {
  const relation = {
    id: "topic:deposit:customers",
    kind: "classification",
    status: "draft",
    parent: "TOTAL",
    children: ["PERSONAL", "CORP"],
    source: "客户分类观察，不代表完整组成。",
    origin: "topic",
    usage: "navigation_only",
    notice: "仅用于发现；不授权完整增减贡献。",
  };
  const descriptors = [
    { code: "TOTAL", name: "总存款", unit: "元", binding_ref: "k1" },
    { code: "PERSONAL", name: "个人存款", unit: "元", binding_ref: "k2" },
    { code: "CORP", name: "对公存款", unit: "元", binding_ref: "k3" },
    { code: "OTHER", name: "无关指标", unit: "元", binding_ref: "k4" },
  ];
  const binding_map = {
    "code:TOTAL": "signed-total",
    k1: "signed-total",
    "code:PERSONAL": "signed-personal",
    k2: "signed-personal",
    "code:CORP": "signed-corp",
    k3: "signed-corp",
    "code:OTHER": "signed-other",
    k4: "signed-other",
  };
  function history() {
    const queried = {
      ...source,
      metric_descriptors: [descriptors[0]],
      evidence_items: [
        {
          type: "fact",
          ref: "raw.total",
          metric_code: "TOTAL",
          org_code: source.org_codes[0],
          date: "2026-08-27",
          value: "100",
        },
      ],
    };
    return [
      user("查询总存款"),
      assistant([{ type: "toolCall", id: "search", name: "metric_search", arguments: {} }]),
      tool(
        "metric_search",
        {
          kind: "analysis_catalog",
          status: "succeeded",
          candidate_map: descriptors.map((item) => ({
            ...item,
            query_recovery: { original_message: "内部恢复字段" },
          })),
          binding_map,
        },
        JSON.stringify({
          items: [descriptors[0], descriptors[3]],
          results: [
            {
              matches: [{ binding_ref: "k1" }, { binding_ref: "k4" }],
              related_metrics: [descriptors[1], descriptors[2]],
              relations: [
                relation,
                {
                  ...relation,
                  id: "deeper",
                  parent: "PERSONAL",
                  children: ["OTHER"],
                },
              ],
            },
          ],
        }),
      ),
      assistant([{ type: "toolCall", id: "query", name: "metric_query", arguments: {} }]),
      tool("metric_query", queried),
      assistant([{ type: "text", text: "已查总存款" }]),
      tool("analysis_answer", {
        kind: "business_report",
        status: "succeeded",
        org_codes: source.org_codes,
        public_answer: "已查总存款",
        tasks: [],
      }),
    ];
  }

  it("保留完整一跳关系与原引用，丢弃无关候选和二跳，不混入已查询事实", async () => {
    const messages = [...history(), user("个人和对公分别多少？")];
    const before = structuredClone(messages);
    const result = await prepareInquiryHistory(request(), messages);

    expect(result.referenceContext[0]).toMatchObject({
      sources: [{ metrics: [{ code: "TOTAL" }] }],
      related_catalog: {
        items: descriptors.slice(0, 3),
        results: [{ relations: [relation] }],
      },
    });
    const references = JSON.stringify(result.referenceContext);
    expect(references).not.toMatch(/OTHER|signed-|deeper|raw.total|query_recovery|内部恢复字段/);
    expect(JSON.stringify(result.messages)).not.toMatch(/k2|k3|PERSONAL|CORP/);
    expect(messages).toEqual(before);

    // 执行仍从授权原生回执恢复，投影不重新登记短引用或构造签名。
    const restored = request();
    restoreAnalysisDiscovery(
      restored,
      result.authorizedMessages.flatMap((message): unknown[] =>
        message.role === "toolResult" ? [message.details] : [],
      ),
    );
    expect(catalogBindingState(restored)).toMatchObject({
      k2: "signed-personal",
      k3: "signed-corp",
    });
  });

  it.each(["query_failed", "catalog_failed", "incomplete", "unsigned", "denied"])(
    "%s 不携带无法完整追溯的历史关系导航",
    async (failure) => {
      const messages = history().map((message) => {
        if (message.role !== "toolResult") return message;
        if (failure === "query_failed" && message.toolName === "metric_query")
          return { ...message, isError: true };
        if (message.toolName !== "metric_search") return message;
        if (failure === "catalog_failed") return { ...message, isError: true };
        if (failure === "incomplete")
          return {
            ...message,
            details: {
              kind: "analysis_catalog",
              status: "succeeded",
              binding_map,
              candidate_map: descriptors.filter((item) => item.code !== "CORP"),
            },
          };
        if (failure === "unsigned")
          return {
            ...message,
            details: {
              kind: "analysis_catalog",
              status: "succeeded",
              candidate_map: descriptors,
              binding_map: { ...binding_map, k3: "" },
            },
          };
        return message;
      });
      const result = await prepareInquiryHistory(request(failure !== "denied"), [
        ...messages,
        user("个人和对公分别多少？"),
      ]);

      expect(result.referenceContext.every((item) => item.related_catalog === undefined)).toBe(
        true,
      );
    },
  );

  it.each([false, true])("原目录页已截断时保留关系未穷尽标记（重复=%s）", async (duplicate) => {
    const messages = history().map((message) =>
      message.role === "toolResult" && message.toolName === "metric_search"
        ? tool(
            "metric_search",
            message.details,
            JSON.stringify({
              items: descriptors,
              results: [
                ...(duplicate ? [{ relations: [relation] }] : []),
                { relations: [relation], has_more_relations: true },
              ],
            }),
          )
        : message,
    );
    const result = await prepareInquiryHistory(request(), [...messages, user("分项呢？")]);

    expect(result.referenceContext[0]?.related_catalog).toMatchObject({
      results: [{ relations: [relation], has_more_relations: true }],
    });
  });

  it.each([1, 4])("多页目录关系仍有界并保留完整成员（每组%s项）", async (size) => {
    const related = Array.from({ length: 30 }, (_, index) => ({
      ...relation,
      id: `group-${index}`,
      children: Array.from({ length: size }, (_, member) => `part-${index}-${member}`),
    }));
    const members = [
      descriptors[0]!,
      ...related
        .flatMap((item) => item.children)
        .map((code, index) => ({
          code,
          name: code,
          unit: "元",
          binding_ref: `k${index + 2}`,
        })),
    ];
    const bindings = Object.fromEntries(
      members.flatMap((item) => [
        [`code:${item.code}`, `signed-${item.code}`],
        [item.binding_ref, `signed-${item.code}`],
      ]),
    );
    const messages = history().map((message) =>
      message.role === "toolResult" && message.toolName === "metric_search"
        ? tool(
            "metric_search",
            {
              kind: "analysis_catalog",
              status: "succeeded",
              candidate_map: members,
              binding_map: bindings,
            },
            JSON.stringify({ items: members, relations: related }),
          )
        : message,
    );
    const result = await prepareInquiryHistory(request(), [...messages, user("分项呢？")]);
    const catalog = result.referenceContext[0]?.related_catalog as {
      items: Array<{ code: string }>;
      results: Array<{
        relations: Array<{ parent: string; children: string[] }>;
        has_more_relations: boolean;
      }>;
    };
    expect(catalog.items.length).toBeLessThanOrEqual(24);
    expect(catalog.results[0]?.relations.length).toBeGreaterThan(0);
    expect(catalog.results[0]?.relations.length).toBeLessThanOrEqual(8);
    expect(catalog.results[0]?.has_more_relations).toBe(true);
    const visible = new Set(catalog.items.map((item) => item.code));
    for (const item of catalog.results[0]?.relations ?? [])
      expect([item.parent, ...item.children].every((code) => visible.has(code))).toBe(true);
  });

  it("不从另一个未查询目标的历史回合借用目录关系", async () => {
    const discoveryOnly = history().filter(
      (message) => message.role !== "toolResult" || message.toolName !== "metric_query",
    );
    const queryOnly = history().filter(
      (message) => message.role !== "toolResult" || message.toolName !== "metric_search",
    );
    const result = await prepareInquiryHistory(request(), [
      ...discoveryOnly,
      ...queryOnly,
      user("个人和对公分别多少？"),
    ]);
    expect(result.referenceContext.every((item) => item.related_catalog === undefined)).toBe(true);
  });
});

describe("归因追问引用上轮正式差额", () => {
  const day = "2026-08-27";
  function answered() {
    const metric = (code: string, value_basis: string, family = "存款") => ({
      code, value_basis, source_metric_code: family + "族", base_name: family, name: family + value_basis,
      binding_ref: "signed:" + code,
    });
    const metrics = [metric("BAL", "当日数"), metric("MOM", "较上月"), metric("YOY", "较同期"),
      metric("NOT_SHOWN", "较年初"), metric("RATE", "较同期增幅"), metric("OTHER", "较同期", "贷款")];
    const values = ["999", "-305", "225", "225", "1.2", "-0.00"];
    const details = {...source, metric_descriptors: metrics, actual_dates: [day],
      evidence_items: metrics.map((m, i) => ({type: "fact", ref: "raw." + m.code, metric_code: m.code,
        org_code: source.org_codes[0], org_name: source.org_names[0], date: day, value: values[i]}))};
    const report = {kind: "business_report", status: "succeeded", public_answer: "存款同比增加，环比减少。贷款同比持平。",
      org_codes: source.org_codes, tasks: [], run_refs: [source.run_ref],
      report: {body_evidence: [{paragraph: 1, evidence_refs: ["raw.YOY", "raw.MOM", "raw.RATE", "raw.BAL"]},
        {paragraph: 2, evidence_refs: ["raw.OTHER", "raw.MOM"]}]}};
    return prior().map(m => m.role === "toolResult" ? {...m, details:
      m.toolName === "analysis_answer" ? report : m.toolName === "metric_query" ? details : m.details} : m);
  }
  it("仅公布最终正文引用的正式差额及方向，保留分别对应的指标与期间", async () => {
    const req = request();
    const {referenceContext} = await prepareInquiryHistory(req, [...answered(), user("为什么会增加？")]);
    const conclusions = referenceContext[0]?.comparison_conclusions;
    expect(conclusions).toMatchObject([
      {ref: "raw.YOY", run_ref: source.run_ref, metric_code: "YOY", base_code: "BAL", date: day,
        period: "yoy", direction: "increase", org_code: source.org_codes[0]},
      {ref: "raw.MOM", metric_code: "MOM", base_code: "BAL", period: "mom", direction: "decrease"},
      {ref: "raw.OTHER", metric_code: "OTHER", base_name: "贷款", period: "yoy", direction: "unchanged"},
    ]);
    expect(JSON.stringify(conclusions)).not.toMatch(/NOT_SHOWN|signed:|raw.RATE/);
    expect(getPriorComparisonConclusions(req)[0]?.binding_ref).toBe("signed:YOY");
    await prepareInquiryHistory(req, [...answered(), ...prior(), user("为什么？")]);
    expect(getPriorComparisonConclusions(req)).toEqual([]);
  });
  it.each(["report", "historical-graph"])("继续问总项时分项只是依据，仍可直接追问分项（%s）", async version => {
    const original = answered().map(message => {
      if (message.role !== "toolResult") return message;
      if (message.toolName === "metric_query") return {...message, details: {
        ...(message.details as object), inquiry_attribution_anchors: [
          {metric_code: "YOY", org_code: source.org_codes[0], date: day},
        ],
      }};
      if (message.toolName !== "analysis_answer") return message;
      return {...message, details: {...(message.details as object), report: {
        body_evidence: [{paragraph: 1, evidence_refs: ["raw.OTHER", "raw.YOY"],
          ...(version === "report" ? {attribution_parent_ref: "raw.YOY"} : {})},
          {paragraph: 2, evidence_refs: ["raw.YOY", "raw.MOM", "raw.OTHER"], chart_refs: []}],
        ...(version === "historical-graph" ? {lineage: {org_name: source.org_names[0], date: day,
          parent: {metric_code: "BAL", metric_name: "存款"}, children: [{metric_code: "LOAN", metric_name: "贷款"}]}} : {}),
      }}};
    });
    const req = request();
    const history = await prepareInquiryHistory(req, [...original, user("刚才的总量，同比怎么回事？")]);
    expect(history.referenceContext[0]?.comparison_conclusions).toContainEqual(expect.objectContaining({
      ref:"raw.OTHER", supporting_for:["raw.YOY"],
    }));
    const prior = getPriorComparisonConclusions(req);
    const pick = (refs: string[]) => {
      const chosen = selectAttributionConclusions(prior, refs, "selected");
      return Array.isArray(chosen) ? chosen.map(item => item.ref) : undefined;
    };
    expect(pick(["raw.YOY", "raw.OTHER"])).toEqual(["raw.YOY"]);
    expect(pick(["raw.OTHER"])).toEqual(["raw.OTHER"]);
    expect(pick(["raw.MOM", "raw.OTHER"])).toEqual(expect.arrayContaining(["raw.MOM", "raw.OTHER"]));
  });
  it("权限撤销或报告未引用当前查询时不提供结论", async () => {
    const rejected = request(false);
    const messages = [...answered(), user("为什么？")];
    await prepareInquiryHistory(rejected, messages);
    expect(getPriorComparisonConclusions(rejected)).toEqual([]);
    const allowed = request();
    const wrongRun = messages.map(m => m.role === "toolResult" && m.toolName === "analysis_answer"
      ? {...m, details: {...(m.details as object), run_refs: ["analysis:other"]}} : m);
    await prepareInquiryHistory(allowed, wrongRun);
    expect(getPriorComparisonConclusions(allowed)).toEqual([]);
  });
});
