import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { BackendApiError, BackendClient } from "../src/backendClient.js";
import { selectAttributionConclusions } from "../src/inquiry/attributionQuery.js";
import { getPriorComparisonConclusions, previousOrganizationGroups } from "../src/inquiry/comparisonConclusions.js";
import { inquiryPermissionDenied, withInquiryAuthorization } from "../src/inquiry/authorization.js";
import { prepareInquiryHistory } from "../src/inquiry/history.js";
import { inquiryResponse } from "../src/inquiry/runtime.js";
import { CONVERSATION_REPLY, createConversationReplyTool } from "../src/tools/turnContract.js";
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
    const metrics = vi.spyOn(backend, "metricCatalogOverview").mockResolvedValue({total: 7, groups: [
      {unit: "元", count: 5, examples: [{code: "M1", name: "存款余额"}]},
      {unit: "%", count: 2, examples: [{code: "M2", name: "不良贷款比率"}]},
    ]});
    const req = testRequestContext(backend, new MemoryCommandBridge(), {
      originalMessage: "我能查看哪些机构的数据？", executionFlow: "inquiry_v1",
    });
    const ask = async (reply_type: string, extra = {}) =>
      await runTool(createConversationReplyTool(), {reply_type, ...extra}, req) as {details: unknown};
    return {backend, orgs, metrics, req, ask};
  }

  it("仅按本轮授权机构去重列名，忽略模型自填名单，历史失权后不能复述", async () => {
    const {ask, req, orgs, metrics, backend} = setup();
    req.orgCatalog = backend.orgCatalog();
    const {details} = await ask("organization_scope", {answer: "丙行有权限。"});
    expect(details).toMatchObject({kind: "conversation_reply", status: "answered", reply_type: "organization_scope",
      history_sources: {organizationScopes: [["A", "B"]]}});
    expect(details).toHaveProperty("answer", expect.stringMatching(/2[\s\S]*甲行[\s\S]*乙行/));
    expect(JSON.stringify(details)).not.toMatch(/丙行|甲行别名/);
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(metrics).not.toHaveBeenCalled();
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status: "resolved", value: {codes: ["A"]}});
    const history = await prepareInquiryHistory(req, [
      user(req.originalMessage), assistant([]), tool(CONVERSATION_REPLY, details), user("再列一遍"),
    ]);
    expect(JSON.stringify(history.messages)).not.toContain("乙行");
    expect(await ask("business_explanation", {answer: "未核验的业务说明"})).toMatchObject({isError: true});
  });

  it("按别名询问一家时只确认该机构，历史权限也只绑定该机构", async () => {
    const {ask, req, backend} = setup();
    req.originalMessage = "我能问甲行别名的数据吗？";
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({
      status: "resolved", value: {codes: ["A"], names: ["甲行"]},
    });
    const {details} = await ask("organization_scope", {org_names: ["甲行别名"], answer: "乙行也可查。"});
    expect(details).toMatchObject({reply_type: "organization_scope", history_sources: {organizationScopes: [["A"]]}});
    expect(details).toHaveProperty("answer", expect.stringMatching(/可以.*甲行/));
    expect(JSON.stringify(details)).not.toMatch(/乙行|甲行别名/);
  });

  it("仅统计点名的机构，自动纠错的名称先确认", async () => {
    const {ask, backend} = setup();
    vi.spyOn(backend, "resolveBusinessField")
      .mockResolvedValueOnce({status: "resolved", value: {codes: ["A"], names: ["甲行"]}})
      .mockResolvedValueOnce({status: "resolved", value: {codes: ["A"], names: ["甲行"]},
        metadata: {resolution_source: "corrected"}});
    const count = await ask("organization_scope", {org_names: ["甲行", "甲行别名"], summary_only: true});
    expect(count.details).toMatchObject({history_sources: {organizationScopes: [["A"]]}});
    expect(count.details).toHaveProperty("answer", expect.stringContaining("1"));
    expect(JSON.stringify(count.details)).not.toMatch(/甲行|乙行/);
    const corrected = await ask("organization_scope", {org_names: ["假行"]});
    expect(corrected.details).toMatchObject({reply_type: "clarification", missing: ["organization"]});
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

  it.each(["ambiguous", "not_found", "needs_confirmation"] as const)("机构 %s 时请用户确认，不报无权或展示全部", async status => {
    const {ask, backend} = setup();
    vi.spyOn(backend, "resolveBusinessField").mockResolvedValue({status});
    const {details} = await ask("organization_scope", {org_names: ["某行"]});
    expect(details).toMatchObject({reply_type: "clarification", missing: ["organization"]});
    expect(JSON.stringify(details)).not.toMatch(/无权|甲行|乙行/);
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
    const {details} = await ask("organization_scope", {summary_only: true});
    expect(details).toHaveProperty("answer", expect.stringContaining("101"));
    expect(details).toHaveProperty("history_sources.organizationScopes", [
      Array.from({length: 100}, (_, i) => String(i)), ["100"],
    ]);
    expect(JSON.stringify(details)).not.toContain("机构名称");
  });

  it("无授权机构、目录临时不可用和鉴权拒绝分别处理", async () => {
    const {ask, req, orgs} = setup();
    req.orgCatalog = Promise.resolve({items: []});
    const {details} = await ask("organization_scope");
    expect(details).toMatchObject({status: "answered"});
    expect(details).toHaveProperty("answer", expect.stringContaining("暂无"));
    req.orgCatalog = Promise.resolve({items: [], status: "temporary_error"});
    expect((await ask("organization_scope")).details).toMatchObject({outcome: "incomplete"});
    delete req.orgCatalog;
    orgs.mockRejectedValue(new BackendApiError(403, "拒绝"));
    await expect(ask("organization_scope")).rejects.toMatchObject({status: 403});
  });

  it("指标概览引用启用目录的数量和样例，不能将目录当成有数据或全部授权", async () => {
    const {ask, metrics, orgs, req} = setup();
    req.originalMessage = "我可以问哪些指标的数据？";
    const {details} = await ask("metric_overview");
    expect(details).toMatchObject({status: "answered", reply_type: "metric_overview"});
    expect(details).toHaveProperty("answer", expect.stringMatching(/7[\s\S]*存款余额[\s\S]*不良贷款比率[\s\S]*权限/));
    const summary = await ask("metric_overview", {summary_only: true});
    expect(summary.details).toHaveProperty("answer", expect.stringContaining("7"));
    expect(JSON.stringify(summary)).not.toContain("存款余额");
    expect(orgs).not.toHaveBeenCalled();
    metrics.mockResolvedValue({total: 3, groups: []});
    expect((await ask("metric_overview")).details).toMatchObject({outcome: "incomplete"});
    metrics.mockRejectedValue(new BackendApiError(401, "登录失效"));
    await expect(ask("metric_overview")).rejects.toMatchObject({status: 401});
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
