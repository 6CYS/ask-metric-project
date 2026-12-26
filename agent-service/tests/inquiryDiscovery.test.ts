import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { BackendApiError, BackendClient, type AvailabilityRequest } from "../src/backendClient.js";
import { discover, preparedDiscovery } from "../src/inquiry/discovery.js";
import { createInquiryQueryTools } from "../src/inquiry/queryTools.js";
import {
  inquiryAnswerAttempts,
  inquiryPayload,
  inquiryToolAdmission,
} from "../src/inquiry/runtime.js";
import {
  createConversationReplyTool,
  CONVERSATION_REPLY,
  previousPartialSelection,
  organizationSets,
} from "../src/tools/turnContract.js";
import { historySources } from "../src/historySources.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";
import { scopeAvailable } from "../src/semantic-task/contextMemory.js";

const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });
const receipt = (details: unknown, toolName = CONVERSATION_REPLY): AgentMessage => ({
  role: "toolResult",
  toolName,
  toolCallId: "call",
  content: [],
  isError: false,
  timestamp: 1,
  details,
});
const period = { start: "2026-01-01", end: "2026-04-30" };
function page(request: AvailabilityRequest, codes: string[]) {
  const { page = 1, page_size = 12 } = request;
  return {
    status: "succeeded" as const,
    mode: "metrics",
    org_count: request.org_codes.length,
    org_names: [],
    request,
    metric_count: codes.length,
    page,
    page_size,
    has_more: codes.length > page * page_size,
    groups: [],
    notice: "",
    items: codes
      .slice((page - 1) * page_size, page * page_size)
      .map((code) => ({ metric_code: code, metric_name: "指标" + code })),
  };
}
function setup() {
  const backend = new BackendClient("https://backend.test.invalid", "test", 100);
  const items = ["甲行", "乙行", "丙行"].map((name, i) => ({
    code: ["A", "B", "C"][i]!,
    name,
    aliases: [],
  }));
  vi.spyOn(backend, "orgCatalog").mockResolvedValue({ items });
  const resolve = vi.spyOn(backend, "resolveBusinessField").mockImplementation((_, raw) => {
    const selected = items.filter((it) => raw.includes(it.name) || raw.includes(it.code));
    const value = { codes: selected.map((it) => it.code), names: selected.map((it) => it.name) };
    if (raw.includes("待定行"))
      return Promise.resolve({
        status: "needs_confirmation",
        metadata: {
          source_codes: value.codes,
          ...(value.codes.length ? { partialMembers: value } : {}),
          issues: [{ rawValue: "待定行", rawValueIndex: 0, reason: "needs_confirmation" }],
          members: raw.map((rawValue, rawValueIndex) => {
            const it = items.find((it) => it.name === rawValue);
            return {
              rawValue,
              rawValueIndex,
              source_excerpt: rawValue,
              ...(it
                ? { status: "resolved", name: it.name, code: it.code, match_kind: "exact" }
                : { status: "needs_confirmation" }),
            };
          }),
        },
      });
    return Promise.resolve({ status: "resolved", value, metadata: { source_codes: value.codes } });
  });
  const overview = vi.spyOn(backend, "metricCatalogOverview").mockResolvedValue({
    total: 2,
    groups: [{ unit: "元", count: 2, examples: [{ name: "存款余额", code: "M" }] }],
  });
  const lookup = vi
    .spyOn(backend, "dataAvailability")
    .mockImplementation((req) =>
      Promise.resolve(
        page(
          req,
          req.org_codes.length > 1
            ? ["x", "y", "z"]
            : req.org_codes[0] === "A"
              ? ["x", "y"]
              : ["y", "z"],
        ),
      ),
    );
  const req = testRequestContext(backend, new MemoryCommandBridge(), {
    originalMessage: "待定行、甲行和乙行能问哪些指标？",
    executionFlow: "inquiry_v1",
  });
  const messages = [user(req.originalMessage)];
  req.turnMessages = () => Promise.resolve(messages);
  const reply = createConversationReplyTool();
  const ask = async (args: Record<string, unknown>, name = CONVERSATION_REPLY) => {
    const result = (await runTool(
      name === CONVERSATION_REPLY ? reply : createInquiryQueryTools().find((t) => t.name === name)!,
      args,
      req,
    )) as { details: unknown; terminate?: boolean };
    messages.push(receipt(result.details, name));
    return result;
  };
  return { req, resolve, overview, lookup, ask, messages };
}
const mixed = { reply_type: "organization_scope", org_names: ["待定行", "甲行", "乙行"] };
const answer = {
  reply_type: "metric_overview",
  answer: "可以查{{org_list}}。{{metrics}} 方便补充{{pending_orgs}}的全称吗？",
};

describe("机构组合回复", () => {
  it("目录不强制引用，排除只扣掉上轮已确认对象，追问原始数量是否包含点名对象", async () => {
    const f = setup();
    vi.spyOn(f.req.backend,"inspectBusinessGoal").mockResolvedValue({question:"",reference_year:null,fragments:[]});
    const read = await f.ask({...mixed, metric_request:{mode:"examples"}});
    expect(JSON.stringify(read)).not.toContain("{{");
    const draft = "您可以查甲行和乙行。全局目录里有存款余额，具体覆盖要另外核对。待定行还需补充全称。";
    const partial = await f.ask({...answer,answer:draft});
    expect(partial.details).toMatchObject({answer:draft, answer_origin:"model",partial:true});
    expect(organizationSets([f.messages])).toEqual(new Map([["h1.confirmed",["A","B"]]]));
    f.req.originalMessage = "除了这两家还可以问几家？";
    f.messages.push(user(f.req.originalMessage));
    const scope = {reply_type:"organization_scope"};
    const minus = await f.ask({...scope,summary_only:true,scope_operation:{
      operator:"difference",left:"authorized",right:"previous_confirmed"}});
    expect(minus.details).toMatchObject({kind:"organization_scope_read",
      history_sources:{organizationScopes:[["C"]], excluded:["A","B"]}});
    const result = await f.ask({...scope,answer:"1家"});
    expect(result.details).toMatchObject({answer:"1家",answer_origin:"model"});
    f.req.originalMessage = "原来3家算上甲行和乙行吗？";
    f.messages.push(user(f.req.originalMessage));
    const check = await f.ask({...scope,org_names:["乙行","甲行"],scope_operation:{
      operator:"contains",left:"previous_base",right:"named"}});
    expect(check.details).toMatchObject({kind:"organization_scope_read",
      history_sources:{calculation:{operator:"contains",left:["A","B","C"],right:["A","B"]}}});
    expect((await f.ask({...scope,answer:"算上了。扣除两家后还剩1家。"})).details)
      .toMatchObject({answer:"算上了。扣除两家后还剩1家。",answer_origin:"model"});
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it("要求扣除上轮所有提及对象，有未确认项时不能用已确认子集代替", async () => {
    const f = setup();
    vi.spyOn(f.req.backend,"inspectBusinessGoal").mockResolvedValue({question:"",reference_year:null,fragments:[]});
    await f.ask({...mixed,metric_request:{mode:"examples"}});
    await f.ask({...answer,answer:"甲行和乙行已确认，请补充待定行全称。"});
    f.req.originalMessage = "除了我提到的所有银行还能查多少家？";
    f.messages.push(user(f.req.originalMessage));
    const r = await f.ask({reply_type:"organization_scope",scope_operation:{
      operator:"difference",left:"authorized",right:"previous_result"}});
    expect(r.details).toMatchObject({kind:"organization_check",resolution_status:"missing"});
    expect(r.details).not.toHaveProperty("history_sources.organizationScopes");
  });
  it("两种点名写法都保留部分结果，目录中的金额门槛属于正式名称",async()=>{
    for(const selection of [{org_scope:"named"},{scope_operation:{operator:"select",left:"named"}}]) {
      const f = setup();
      f.overview.mockResolvedValue({total:1,groups:[{unit:"户",count:1,examples:[{code:"M",name:"5万元以下存款户数"}]}]});
      const read = await f.ask({...mixed,...selection,metric_request:{mode:"examples"}});
      expect(read.details).toMatchObject({scope:"named",history_sources:{organizationScopes:[["A","B"]]}});
      const draft="甲行和乙行可查。目录里有5万元以下存款户数，实际记录要另查。待定行请提供编码。";
      const result=await f.ask({...answer,answer:draft});
      expect(result.details).toMatchObject({answer_origin:"model",answer:draft,partial:true});
      const report = receipt({kind:"business_report",status:"succeeded",answer_policy:"verified_report_v1",
        delivery:"business_evidence_v1",public_answer:draft,report:{summary:draft,sections:[]},
        discovery_sources:(read.details as {history_sources:unknown}).history_sources},"analysis_answer");
      expect(organizationSets([[...f.messages.slice(0,-1),report]])).toEqual(new Map([["h1.confirmed",["A","B"]]]));
      expect(organizationSets([f.messages.slice(0,-1)]).size).toBe(0);
    }
  });

  it.each(["余额为**900**元","本期增长 **3**%","本期存款为9亿","本期客户数10000户"])("目录证据不提供业务值 %s",async draft=>{
    const f=setup();
    await f.ask({...mixed,metric_request:{mode:"examples"}});
    expect((await f.ask({...answer,answer:draft})).details).toHaveProperty("error_code","DISCOVERY_DRAFT");
  });

  it("差集保留累计排除项，加回后仅保留未加回的对象",async()=>{
    const f=setup();
    vi.spyOn(f.req.backend,"inspectBusinessGoal").mockResolvedValue({question:"",reference_year:null,fragments:[]});
    const ask = {reply_type:"organization_scope"};
    for (const [name,operator,left,excluded] of [
      ["甲行","difference","authorized",["A"]],
      ["乙行","difference","previous_result",["A","B"]],
      ["甲行","union","previous_result",["B"]],
    ] as const){
      f.req.originalMessage = name;
      f.messages.push(user(name));
      const read = await f.ask({...ask,org_names:[name],scope_operation:{operator,left,right:"named"}});
      expect(read.details).toMatchObject({history_sources:{excluded}});
      await f.ask({...ask,answer:operator==="union"?"丙行和甲行":excluded.length===1?"乙行和丙行":"丙行"});
    }
  });

  it("模型可以按主题引用单个例子，未选的指标不强制列出", async () => {
    const f = setup();
    f.overview.mockResolvedValue({
      total: 2,
      groups: [
        {
          unit: "元",
          count: 2,
          examples: [
            { code: "M", name: "存款余额" },
            { code: "L", name: "贷款余额" },
          ],
        },
      ],
    });
    await f.ask({ ...mixed, metric_request: { mode: "examples" } });
    const result = await f.ask({
      ...answer,
      answer: "可以问{{org_list}}的{{example_2}}。请补充{{pending_orgs}}的全称。",
    });
    expect(result.details).toHaveProperty(
      "answer",
      expect.stringMatching(/甲行、乙行的贷款余额[\s\S]*另查/),
    );
    expect(JSON.stringify(result.details)).not.toContain("存款余额");
  });
  it("核实和指标目录读完后一次交付，待确认名单保持独立", async () => {
    const f = setup();
    await f.ask(mixed);
    expect(
      inquiryToolAdmission(f.messages, CONVERSATION_REPLY, { reply_type: "metric_overview" }),
    ).toBeUndefined();
    expect(inquiryToolAdmission(f.messages, "metric_query")).toBeUndefined();
    const read = await f.ask({ reply_type: "metric_overview" });
    expect(read.terminate).not.toBe(true);
    expect(inquiryAnswerAttempts(f.messages)).toBe(0);
    expect(preparedDiscovery(f.messages, "other")).toBeUndefined();
    expect(
      historySources([read.details], () => {
        throw Error("invalid");
      }).organizationScopes,
    ).toEqual([["A", "B"]]);
    const payload = inquiryPayload(
      {
        tools: [
          { name: "metric_query" },
          { name: CONVERSATION_REPLY, parameters: createConversationReplyTool().parameters },
        ],
      },
      f.messages,
      false,
      "native",
      f.req,
    );
    expect(payload.tools).toMatchObject([
      { name: "metric_query" },
      { name: CONVERSATION_REPLY, parameters: { required: ["reply_type", "answer"] } },
    ]);
    const final = await f.ask(answer);
    expect(final.details).toMatchObject({
      partial: true,
      reply_type: "clarification",
      answer: expect.stringMatching(/可以查甲行、乙行。.*存款余额.*另查.*“待定行”/u) as unknown,
    });
    expect(previousPartialSelection(f.messages)).toMatchObject({
      codes: ["A", "B"],
      metric_request: { mode: "examples" },
    });
    expect(f.lookup).not.toHaveBeenCalled();
    f.req.originalMessage = "丙行";
    f.messages.push(user(f.req.originalMessage));
    const completed = await f.ask({
      reply_type: "organization_scope",
      org_scope: "complete_previous",
      org_names: ["丙行"],
    });
    expect(completed.details).toMatchObject({
      kind: "metric_discovery_read",
      pending: [],
      history_sources: { organizationScopes: [["A", "B", "C"]] },
    });
  });
  it("同一请求带期限和部分成员时，交集不缩水，补身份后沿用期间", async () => {
    const f = setup();
    const spec = { mode: "common", ...period };
    await f.ask({ ...mixed, metric_request: spec });
    const final = await f.ask(answer);
    expect(final.details).toMatchObject({
      partial: true,
      answer: expect.stringContaining("暂不能确定") as unknown,
    });
    expect(f.lookup).not.toHaveBeenCalled();
    f.messages.push(user("丙行"));
    f.req.originalMessage = "丙行";
    await f.ask({
      reply_type: "organization_scope",
      org_scope: "complete_previous",
      org_names: ["丙行"],
    });
    expect(f.lookup).toHaveBeenCalledTimes(3);
    expect(f.lookup.mock.calls[2]?.[0]).toMatchObject({ ...period, org_codes: ["C"] });
  });
  it.each([true,false])("目录连续两次无依据数值后由模型限范围修订，无程序拼接（成功=%s）", async corrected => {
    const f = setup();
    f.overview.mockRejectedValue(new BackendApiError(503, "unavailable"));
    await f.ask({ ...mixed, metric_request: { mode: "examples" } });
    const bad = { ...answer, answer: "余额为900元，丙行也可查。" };
    expect((await f.ask(bad)).details).toMatchObject({ error_code: "DISCOVERY_DRAFT" });
    expect((await f.ask(bad)).details).toMatchObject({error_code:"DISCOVERY_DRAFT",final_revision:true});
    expect(inquiryPayload({tools:[{name:CONVERSATION_REPLY},{name:"metric_query"}]}, f.messages).tools)
      .toMatchObject([{name:CONVERSATION_REPLY}]);
    expect(inquiryToolAdmission(f.messages,"metric_query")).toHaveProperty("block");
    expect(inquiryToolAdmission(f.messages,CONVERSATION_REPLY,{reply_type:"metric_overview"})).toBeUndefined();
    const draft = "甲行和乙行均在授权范围内，指标目录暂时无法核实。请补充待定行的全称。";
    const safe = await f.ask(corrected ? {...answer,answer:draft} : bad);
    expect(safe.details).toMatchObject(corrected
      ? {partial:true,answer:draft,answer_origin:"model_limited"}
      : {outcome:"incomplete",error_code:"DISCOVERY_DRAFT"});
    expect(JSON.stringify(safe)).not.toMatch(/900|丙行|共0/);
  });
  it.each([false, true])("两次退修后的目录回答按实际资料缺口判断完成度，目录不可用为 %s", async unavailable => {
    const f = setup();
    f.req.originalMessage = "甲行和乙行能问哪些指标？";
    f.messages[0] = user(f.req.originalMessage);
    if (unavailable) f.overview.mockRejectedValue(new BackendApiError(503, "unavailable"));
    await f.ask({ ...mixed, org_names: ["甲行", "乙行"], metric_request: { mode: "examples" } });
    const bad = { ...answer, answer: "甲行存款余额为900元。" };
    expect((await f.ask(bad)).details).toMatchObject({ error_code: "DISCOVERY_DRAFT" });
    expect((await f.ask(bad)).details).toMatchObject({ final_revision: true });
    const draft = unavailable
      ? "甲行和乙行均在授权范围内，指标目录暂时无法核实。"
      : "甲行和乙行均在授权范围内。全局目录有存款余额，具体记录覆盖需另行核实。";
    const result = await f.ask({ ...answer, answer: draft });
    expect(result.details).toMatchObject({ status: "answered", answer: draft });
    if (unavailable) expect(result.details).toHaveProperty("partial", true);
    else expect(result.details).not.toHaveProperty("partial");
    expect(f.overview).toHaveBeenCalledOnce();
    expect(f.lookup).not.toHaveBeenCalled();
  });
  it("空的点名范围和排除缺项不能执行全量扫描", async () => {
    for (const org_scope of ["named", "exclude"]) {
      const f = setup();
      const r = await f.ask({
        reply_type: "organization_scope",
        org_scope,
        org_names: ["待定行"],
        metric_request: { mode: "union" },
      });
      expect(r.details).toMatchObject({ kind: "organization_check" });
      expect(f.lookup).not.toHaveBeenCalled();
    }
  });
  it("覆盖工具只在指定机构上执行，逐家返回后可从普通答复交付", async () => {
    const f = setup();
    f.req.originalMessage = "甲行和乙行分别有哪些记录？";
    const start = await f.ask(
      {
        dimension: "metrics",
        scope: "named",
        org_names: ["甲行", "乙行"],
        coverage: "each",
        ...period,
      },
      "metric_availability",
    );
    expect(start.details).toMatchObject({
      kind: "metric_discovery_read",
      request: { mode: "each" },
    });
    expect(f.lookup.mock.calls.map(([p]) => p.org_codes)).toEqual([["A"], ["B"]]);
    expect(inquiryToolAdmission(f.messages, CONVERSATION_REPLY, answer)).toBeUndefined();
    const end = await f.ask({
      reply_type: "metric_overview",
      answer: "{{org_list}}的结果如下。{{metrics}}",
    });
    expect(end.details).toHaveProperty(
      "answer",
      expect.stringMatching(/甲行，.*指标x、指标y[\s\S]*乙行，.*指标y、指标z/),
    );
  });
});

describe("记录覆盖的证据范围", () => {
  it("逐家覆盖里一组故障不丢另一组，不把失败报成零", async () => {
    const f = setup();
    f.req.originalMessage = "甲行和乙行分别有什么记录？";
    f.lookup
      .mockImplementationOnce((req) => Promise.resolve(page(req, ["a"])))
      .mockRejectedValueOnce(new BackendApiError(503, "unavailable"));
    await f.ask({
      reply_type: "organization_scope",
      org_names: ["甲行", "乙行"],
      metric_request: { mode: "each" },
    });
    const result = await f.ask({
      reply_type: "metric_overview",
      answer: "{{org_list}}的记录。{{metrics}}",
    });
    expect(result.details).toMatchObject({ partial: true });
    expect(result.details).toHaveProperty(
      "answer",
      expect.stringMatching(/甲行，.*指标a[\s\S]*乙行的指标记录暂时无法核实/u),
    );
  });
  it("禁止将机构数量当作金额引用", async () => {
    const f = setup();
    f.req.originalMessage = "甲行的数据能问什么？";
    await f.ask({
      reply_type: "organization_scope",
      org_names: ["甲行"],
      metric_request: { mode: "examples" },
    });
    const result = await f.ask({
      reply_type: "metric_overview",
      answer: "{{org_list}}，余额{{org_count}}万元。{{metrics}}",
    });
    expect(result.details).toMatchObject({ error_code: "DISCOVERY_DRAFT" });
  });
  it("交集读取每家的后续页，使用编码相交", async () => {
    const f = setup();
    const many = Array.from({ length: 50 }, (_, i) => "A" + i);
    f.lookup.mockImplementation((req) =>
      Promise.resolve(page(req, req.org_codes[0] === "A" ? [...many, "last"] : ["last", "none"])),
    );
    const result = await discover(f.req, { mode: "common", ...period }, ["A", "B"]);
    expect(f.lookup.mock.calls.map(([p]) => p.page)).toEqual([1, 2, 1]);
    expect(result.groups).toMatchObject([
      { total: 1, items: [{ metric_code: "last" }], has_more: false },
    ]);
  });
  it.each(["missing", "scope", "duplicate", "count", "conflict"])(
    "分页不一致 %s 时不输出交集",
    async (mode) => {
      const f = setup();
      const many = Array.from({ length: 51 }, (_, i) => "A" + i);
      f.lookup.mockImplementation((req) => {
        const r = page(req, many);
        if (req.page === 2) {
          if (mode === "missing") r.items = [];
          if (mode === "scope") r.request = { ...req, org_codes: ["C"] };
          if (mode === "duplicate") r.items[0]!.metric_code = "A0";
          if (mode === "count") r.metric_count--;
          if (mode === "conflict" && req.org_codes[0] === "B")
            r.items[0]!.metric_name = "另一个口径";
        }
        return Promise.resolve(r);
      });
      expect(await discover(f.req, { mode: "common" }, ["A", "B"])).toMatchObject({
        failed: true,
        groups: [],
      });
    },
  );
  it("权限失败立即停止，超预算不冒充完整结果", async () => {
    const f = setup();
    f.lookup.mockRejectedValueOnce(new BackendApiError(403, "denied"));
    await expect(discover(f.req, { mode: "each" }, ["A", "B"])).rejects.toMatchObject({
      status: 403,
    });
    expect(f.lookup).toHaveBeenCalledTimes(1);
    expect(
      await discover(
        f.req,
        { mode: "each" },
        Array.from({ length: 13 }, (_, i) => String(i)),
      ),
    ).toMatchObject({ groups: [], limitation: expect.any(String) as unknown });
    expect(f.lookup).toHaveBeenCalledTimes(1);
  });
  it("缓存只复用相同的请求、机构、口径、期间和页", async () => {
    const f = setup();
    const spec = { mode: "union" as const, ...period, page_size: 2 };
    for (const params of [spec, spec, { ...spec, page: 2 }, { ...spec, start: "2025-01-01" }])
      await discover(f.req, params, ["A", "B"]);
    await discover(f.req, spec, ["A"]);
    expect(f.lookup).toHaveBeenCalledTimes(4);
    expect(f.lookup.mock.calls[0]?.[0]).toMatchObject({
      ...period,
      match: "any",
      dimension: "metrics",
      org_codes: ["A", "B"],
    });
    expect((await discover(f.req, { ...spec, page: 2 }, ["A", "B"])).groups).toMatchObject([
      { total: 3, items: [{ metric_code: "z" }], has_more: false },
    ]);
  });
  it("按100个编码分批复核，纠错、重复和部分命中不能恢复旧资源", async () => {
    const f = setup();
    f.resolve.mockImplementation((_, codes) =>
      Promise.resolve({ status: "resolved", value: { codes } }),
    );
    expect(
      await scopeAvailable(
        f.req,
        Array.from({ length: 101 }, (_, i) => String(i)),
      ),
    ).toBe(true);
    expect(f.resolve.mock.calls.map(([, codes]) => codes.length)).toEqual([100, 1]);
    f.resolve
      .mockResolvedValueOnce({
        status: "resolved",
        value: { codes: ["A"] },
        metadata: { resolution_source: "corrected" },
      })
      .mockResolvedValueOnce({ status: "resolved", value: { codes: ["B", "B"] } })
      .mockResolvedValueOnce({
        status: "ambiguous",
        metadata: { partialMembers: { codes: ["C"] } },
      });
    for (const code of ["A", "B", "C"]) expect(await scopeAvailable(f.req, [code])).toBe(false);
  });
});
