import { Type } from "@earendil-works/pi-ai";
import type { AgentHarnessTool, AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { currentTurnEvidence } from "../src/answerEvidence.js";
import { BackendApiError, type BackendClient } from "../src/backendClient.js";
import type { AskMetricRequestContext } from "../src/requestContext.js";
import { readKnowledgePlan } from "../src/inquiry/topics/knowledge.js";
import { createTopicQueryTool } from "../src/inquiry/topics/tool.js";
import { inquiryPayload, normalizeInquiryArguments } from "../src/inquiry/runtime.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";

const layout = () => ({
  title: "经营对比报告",
  sections: [
    { id: "balance", title: "规模", metric_codes: ["P", "SUPPLEMENT"], table: true },
    { id: "advice", title: "建议", metric_codes: [], table: false },
  ],
});
const metric = { code: "P", name: "测试余额", unit: "元", binding_ref: "signed:P" };
const user = (): AgentMessage => ({ role: "user", content: "经营报告", timestamp: 1 });
const message = (details: unknown): AgentMessage => ({
  role: "toolResult",
  toolName: "topic_query",
  toolCallId: "topic",
  timestamp: 2,
  content: [],
  details,
  isError: false,
});
const args = {
  topic_id: "finance",
  scope: "named",
  org_names: ["甲行", "乙行"],
  date: "2026-07-31",
};

interface TopicResult {
  content: [{ type: "text"; text: string }];
  details: {
    kind: string;
    code?: string;
    org_codes?: string[];
    notice?: string;
    topic_execution: { key: string; version: string; analysis_guidance: string };
  };
}

async function run(setup: ReturnType<typeof fixture>, input: object = args) {
  return (await runTool(setup.tool, input, setup.request)) as TopicResult;
}

function fixture(
  options: { bounded?: boolean; reuse?: boolean; layout?: boolean } = {},
) {
  const plan = {
    version: "a".repeat(64),
    entry: {
      id: "finance",
      title: "报告",
      text: "比较规模变化，指出数据覆盖期间。",
      enabled: true,
      batch_query_enabled: true,
      metric_codes: ["P"],
      ...(options.layout === false ? {} : { report_layout: layout() }),
    },
  };
  const source = {
    kind: "analysis_evidence",
    status: "succeeded",
    run_ref: "run:finance",
    org_codes: ["A", "B"],
    org_names: [options.bounded ? "甲行".repeat(12000) : "甲行", "乙行"],
    analysis_date: "2026-07-31",
    rows: [],
    facts: [],
    observations: [],
    gaps: [],
    metric_descriptors: [metric],
    evidence_items: [
      {
        type: "fact",
        ref: "p-a",
        metric_code: "P",
        org_code: "A",
        date: "2026-07-31",
        value: "100",
        unit: "元",
        display: "100元",
      },
      {
        type: "fact",
        ref: "p-b",
        metric_code: "P",
        org_code: "B",
        date: "2026-07-31",
        value: "200",
        unit: "元",
        display: "200元",
      },
    ],
    plan: { objective: "报告", requirements: [], steps: [], scope_notice: "指定机构" },
  };
  const messages: AgentMessage[] = [user()];
  const backend = {
    resolveOrganizationScope: vi.fn().mockResolvedValue({ status: "needs_confirmation" }),
    knowledgeAnalysisPlan: vi.fn().mockResolvedValue(plan),
    analysisBindMetrics: vi.fn().mockResolvedValue({ items: [metric] }),
  };
  const request = testRequestContext(
    backend as unknown as BackendClient,
    new MemoryCommandBridge(),
    {
      turnMessages: () => Promise.resolve(messages),
      answerEvidence: () => Promise.resolve(
        options.reuse ? [{ ref: "e1", evidence: source }] : currentTurnEvidence(messages),
      ),
    },
  );
  const execute = vi.fn<AgentHarnessTool<AskMetricRequestContext>["execute"]>(() =>
    Promise.resolve({
      content: [],
      details: options.reuse
        ? { kind: "inquiry_query_reuse", status: "succeeded", run_ref: source.run_ref }
        : source,
    }),
  );
  const query: AgentHarnessTool<AskMetricRequestContext> = {
    name: "metric_query",
    label: "查询",
    description: "隔离工具边界",
    parameters: Type.Object({}),
    execute,
  };
  const tool = createTopicQueryTool(query);
  return { plan, source, messages, backend, request, execute, tool };
}

describe("主题报告方案执行快照", () => {
  it("模型只给出周期数量时保留原问和机构，不能因层级不同重复拒绝", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    f.request.originalMessage = "紫金近半年的贷款质量如何？";
    const calendar = {unit: "month", count: 6};
    const org_names = ["江苏紫金农村商业银行"];
    const input = {topic_id: "loan_quality", scope: "named", org_names, time: calendar};
    const normalized = normalizeInquiryArguments("topic_query", input, f.request, []);
    expect(normalized.args).toEqual({topic_id: input.topic_id, scope: input.scope, org_names,
      date: f.request.originalMessage, date_calendar: calendar});
    await run(f, {...normalized.args, topic_id: args.topic_id});
    expect(f.execute.mock.calls[0]?.[1]).toMatchObject({org_names,
      target_change: {time: {expression: f.request.originalMessage, calendar}}});
    for (const time of [{...calendar, count: 0}, {...calendar, base: {}}, {...calendar, calendar}]) {
      const invalid = {...input, time};
      expect(normalizeInquiryArguments("topic_query", invalid, f.request, []).args).toEqual(invalid);
    }
  });

  it("专题和报告使用同一套期间参数并传到正式取数", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = {version: 1, time_contract: 3};
    const tools = [{function: {name: f.tool.name, parameters: f.tool.parameters}}];
    const visible = inquiryPayload({tools}, [], false, "native", f.request).tools as typeof tools;
    expect(visible[0]?.function.parameters).toHaveProperty("properties.time");
    expect(visible[0]?.function.parameters).not.toHaveProperty("properties.date");
    const time = {expression: "近半年", calendar: {unit: "month", count: 6}};
    const input = {topic_id: args.topic_id, scope: args.scope, org_names: args.org_names, time};
    const normalized = normalizeInquiryArguments("topic_query", input, f.request, []);
    await run(f, normalized.args);
    expect(f.execute.mock.calls[0]?.[1]).toMatchObject({
      target_change: {time}, date: time.expression, date_calendar: time.calendar,
    });
    const convert = (value: unknown) => normalizeInquiryArguments("topic_query", {time: value}, f.request, []).args;
    expect(convert("latest_common")).toEqual({date: "latest", selection: "latest_common"});
    expect(convert("inherit")).toEqual({date: "inherit"});
    expect(convert({expression: "两期", calendar: {dates: ["2024-03-31", "2024-02-29"]}}))
      .toMatchObject({date_calendar: {start: "2024-02-29", end: "2024-03-31"}});
    expect(normalizeInquiryArguments("topic_query", {...args, time}, f.request, []).fields).toEqual([]);
  });

  it("方案单位快照过时仍使用本次签发的指标绑定", async () => {
    const f = fixture();
    f.backend.analysisBindMetrics.mockResolvedValue({items: [{...metric, unit: "万元"}]});
    const result = await run(f);
    expect(result.details.kind).toBe("analysis_evidence");
    expect(f.execute).toHaveBeenCalledOnce();
  });

  const previous = {
    version: 1 as const,
    ref: "target:old",
    operationId: "op-old",
    sourceQuestion: "乙行经营情况",
    topic: "经营报告",
    organizations: { codes: ["B"], names: ["乙行"] },
    time: { date_selection: "latest_snapshot", anchor_date: "2026-07-31" },
  };

  it("独立报告省略机构时取认证账号，旧会话的机构不进入查询", async () => {
    const f = fixture();
    f.request.originalMessage = "帮我生产经营报告";
    f.request.inquiryTargetContext = { version: 1, baseline: previous };
    await run(f, { topic_id: args.topic_id, date: args.date });
    expect(f.execute.mock.calls[0]?.[1]).toMatchObject({
      scope: "named",
      org_names: [f.request.actor.org_code],
      method: "observe",
      target_change: { mode: "new" },
    });
  });

  it.each([true, "增长从哪里来"])("按方案查询同样传递本轮归因声明 %s", async declaration => {
    const f = fixture({layout: false});
    f.request.originalMessage = "规模有什么变化，增长从哪里来？";
    f.request.inquiryTargetContext = { version: 1 };
    await run(f, { ...args, attribution_request: declaration });
    expect(f.execute.mock.calls[0]?.[1]).toMatchObject({
      target_change: { mode: "new", attribution_request: declaration },
    });
  });

  it("请求成员行集合须提供来自本次问题的范围依据；原错参不能触发取数", async () => {
    const f = fixture();
    f.request.originalMessage = "帮我生产经营报告";
    const broad = { ...args, scope: "all_banks", org_names: [] };
    for (const parameters of [
      broad,
      { ...broad, scope_source: "各家成员行" },
      { ...broad, scope_source: "报告" },
      { ...broad, scope_source: f.request.originalMessage },
    ]) {
      const result = await run(f, parameters);
      expect(result.details.code).toBe("TOPIC_SCOPE_REQUIRED");
    }
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("通过现有正式集合解析后可以直接查询各行，不需要逐家点名", async () => {
    const f = fixture();
    f.request.originalMessage = "给我各行的经营对比报告";
    f.backend.resolveOrganizationScope.mockResolvedValue({
      status: "resolved",
      value: {
        codes: ["A", "B"],
        names: ["甲行", "乙行"],
      },
      metadata: { cohort_source_verified: true },
    });
    await run(f, { ...args, scope: "all_banks", org_names: [], scope_source: "各行" });
    expect(f.backend.resolveOrganizationScope.mock.calls).toHaveLength(1);
    expect(f.execute.mock.calls[0]?.[1]).toMatchObject({
      scope: "all_banks",
      method: "ranking",
    });
  });

  it.each([false, true])("未填摘录时返回候选，模型确认原文后才查询（旧布局 %s）", async layout => {
    const f = fixture({ layout });
    f.request.originalMessage = "给我比较各行近期贷款规模";
    const broad = { ...args, scope: "all_banks", org_names: [] };
    f.backend.resolveOrganizationScope
      .mockResolvedValueOnce({ status: "needs_confirmation", metadata: { cohort_source_candidate: "各行" } })
      .mockResolvedValueOnce({ status: "resolved", metadata: { cohort_source_verified: true } });
    const pending = await run(f, broad);
    expect(pending.details).toMatchObject({ code: "TOPIC_SCOPE_REQUIRED", notice: expect.stringContaining("各行") });
    expect(f.execute).not.toHaveBeenCalled();
    const confirmed = await run(f, { ...broad, scope_source: "各行" });
    expect(confirmed.details.kind).toBe("analysis_evidence");
    expect(f.backend.resolveOrganizationScope.mock.calls).toMatchObject([
      [{ sourceText: f.request.originalMessage, verifySourceQuestion: f.request.originalMessage }, {}],
      [{ sourceText: "各行", verifySourceQuestion: f.request.originalMessage }, {}],
    ]);
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it.each(["只看甲行，不比较各家银行", "各家银行中仅看甲行和乙行"])("候选集合不能替代原问的机构限定：%s", async question => {
    const f = fixture({ layout: false });
    f.request.originalMessage = question;
    f.backend.resolveOrganizationScope.mockResolvedValueOnce({
      status: "needs_confirmation", metadata: { cohort_source_candidate: "各家银行" },
    }).mockResolvedValue({ status: "resolved", metadata: { cohort_source_verified: true } });
    const result = await run(f, { ...args, scope: "all_banks", org_names: [] });
    expect(result.details.code).toBe("TOPIC_SCOPE_REQUIRED");
    expect(f.backend.resolveOrganizationScope).toHaveBeenCalledOnce();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("已给出集合原文但账号无权限时停止取数", async () => {
    const f = fixture();
    f.request.originalMessage = "给我比较各行近期贷款规模";
    const forbidden = new BackendApiError(403, "无法确认当前账号的机构权限", "PERMISSION_DENIED");
    f.backend.resolveOrganizationScope.mockRejectedValue(forbidden);
    await expect(run(f, { ...args, scope: "all_banks", org_names: [], scope_source: "各行" })).rejects.toBe(forbidden);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("摘录错位时返回唯一的原文集合名称供修正，不据此直接查询", async () => {
    const f = fixture();
    f.request.originalMessage = "请按最近一期数据对比全辖各家农商行的经营情况，生成一份经营对比报告。";
    f.backend.resolveOrganizationScope.mockResolvedValue({
      status: "needs_confirmation", metadata: {cohort_source_candidate: "全辖各家农商行"},
    });
    const result = await run(f, {...args, scope: "all_banks", org_names: [], scope_source: "全辖各家农商行对比"});
    expect(result.details.notice).toContain("全辖各家农商行");
    expect(result.details.code).toBe("TOPIC_SCOPE_REQUIRED");
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("未确认的全辖范围不能因查询方案有无旧布局而放行", async () => {
    const f = fixture();
    f.request.originalMessage = "各行经营报告";
    f.backend.resolveOrganizationScope.mockResolvedValue({
      status: "resolved",
      value: {
        codes: ["A", "B"],
        names: ["甲行", "乙行"],
      },
    });
    const cohort = { ...args, scope: "all_banks", org_names: [] };
    const result = await run(f, { ...cohort, scope_source: "各行" });
    expect(result.details.code).toBe("TOPIC_SCOPE_REQUIRED");
    expect(f.execute).not.toHaveBeenCalled();
    const regular = fixture({ layout: false });
    await run(regular, cohort);
    expect(regular.execute).not.toHaveBeenCalled();
  });

  it("首次查询确认全集后同一请求复用原回执", async () => {
    const f = fixture();
    f.request.inquiryTargetContext = { version: 1 };
    f.request.originalMessage = "各行的经营对比";
    f.backend.resolveOrganizationScope.mockResolvedValue({
      status: "resolved",
      metadata: { cohort_source_verified: true },
    });
    const target = {
      ...previous,
      operationId: f.request.operationId,
      organizations: {
        codes: ["A", "B"],
        names: ["甲行", "乙行"],
        scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
      },
    };
    f.execute.mockImplementationOnce(() =>
      Promise.resolve({
        content: [],
        details: { ...f.source, inquiry_target_snapshot: target },
      }),
    );
    const params = { ...args, scope: "all_banks", org_names: [], scope_source: "各行" };
    const first = await run(f, params);
    f.messages.push(message(first.details));
    const again = await run(f, params);
    expect(again.details.kind).toBe("inquiry_query_reuse");
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it("同轮组合两个不同方案，沿用业务目标、原机构和指定统计日", async () => {
    const f = fixture({layout:false});
    const objective = "比较经营效率与资产质量";
    f.request.originalMessage = "比较甲行和乙行七月末的经营效率与资产质量";
    f.request.inquiryTargetContext = {version:1};
    const target = {
      ...previous, topic:objective, operationId:f.request.operationId,
      sourceQuestion:f.request.originalMessage,
      organizations:{codes:["A","B"],names:args.org_names},
      time:{date_selection:"exact",start:args.date,end:args.date},
    };
    f.execute.mockResolvedValueOnce({content:[], details:{...f.source,inquiry_target_snapshot:target}});
    const first = await run(f, {...args, objective});
    expect(f.execute.mock.calls[0]?.[1]).toMatchObject({target_change:{topic:objective, date:args.date}});
    f.messages.push(message(first.details));
    const secondPlan = {...f.plan.entry, id:"quality", title:"资产质量", metric_codes:["Q"]};
    f.backend.knowledgeAnalysisPlan.mockResolvedValueOnce({...f.plan, entry:secondPlan});
    f.backend.analysisBindMetrics.mockResolvedValueOnce({items:[{...metric,code:"Q",binding_ref:"signed:Q"}]});
    const second = await run(f, {topic_id:"quality", scope:"inherit",date:"inherit",objective:"不能覆盖主目标"});
    expect(second.details.topic_execution).toMatchObject({topic_id:"quality", topic_name:"资产质量"});
    expect(f.execute).toHaveBeenCalledTimes(2);
    const supplement = f.execute.mock.calls[1]?.[1];
    expect(supplement).toMatchObject({method:"observe",purpose:"资产质量"});
    for (const field of ["scope","org_names","date","target_change"]) expect(supplement).not.toHaveProperty(field);
  });

  it("已有主体的全辖排名只用成员作对照，保留本轮核实的查询主体", async () => {
    const f = fixture();
    f.request.originalMessage = "甲行在各行中排第几？";
    f.backend.resolveOrganizationScope.mockResolvedValue({
      status: "resolved",
      value: {
        codes: ["A", "B"],
        names: ["甲行", "乙行"],
      },
      metadata: { cohort_source_verified: true },
    });
    const target = {
      ...previous,
      operationId: f.request.operationId,
      organizations: { codes: ["A"], names: ["甲行"] },
    };
    f.execute.mockImplementationOnce(() =>
      Promise.resolve({
        content: [],
        details: { ...f.source, inquiry_target_snapshot: target },
      }),
    );
    const r = await run(f, { ...args, scope: "all_banks", org_names: [], scope_source: "各行" });
    expect(r.details.org_codes).toEqual(["A", "B"]);
    expect(r.details).toMatchObject({ inquiry_target_snapshot: target });
  });

  it("明确沿用机构的追问只更新期间，不覆盖已确定的机构条件", async () => {
    const f = fixture();
    f.request.originalMessage = "换成六月末呢？";
    f.request.inquiryTargetContext = { version: 1, baseline: previous };
    await run(f, { topic_id: args.topic_id, date: "六月末", scope: "inherit" });
    expect(f.execute.mock.calls[0]?.[1]).toMatchObject({
      target_change: { mode: "update", base_ref: previous.ref, topic: "报告", date: "六月末" },
    });
    const query = f.execute.mock.calls[0]!;
    expect(query[1]).not.toHaveProperty("scope");
    expect(query[1]).not.toHaveProperty("org_names");
  });

  it("已有同轮受治理的集合可直接继续全辖报告，保留已授权排除条件", async () => {
    const f = fixture();
    f.request.originalMessage = "全辖排名";
    const target = {
      ...previous,
      operationId: f.request.operationId,
      organizations: {
        codes: ["A"],
        names: ["甲行"],
        scope: {
          kind: "authorized_cohort",
          cohort: "rural_commercial_banks",
          exclude_codes: ["B"],
        },
      },
    };
    f.messages.push(message({ inquiry_target_snapshot: target }));
    f.request.inquiryTargetContext = { version: 1 };
    const result = await run(f, { topic_id: args.topic_id, scope: "inherit", date: args.date });
    expect(result.details.kind).toBe("analysis_evidence");
    expect(f.backend.resolveOrganizationScope).not.toHaveBeenCalled();
    const query = f.execute.mock.calls[0]!;
    expect(query[1]).toMatchObject({ method: "ranking" });
    expect(query[1]).not.toHaveProperty("scope");
    expect(query[1]).not.toHaveProperty("target_change");
  });

  it("旧方案中的章节配置不影响正式指标绑定", () => {
    const f = fixture();
    f.plan.entry.report_layout!.sections[1]!.id = "balance";
    const plan = readKnowledgePlan(f.plan, "finance");
    expect(plan).not.toHaveProperty("report_layout");
    expect(plan.metric_codes).toEqual(["P"]);
    expect(plan.version).toBe(f.plan.version);
  });

  it.each([false, true])("取数回执提供方案说明和可用指标：bounded=%s", async (bounded) => {
    const f = fixture({bounded});
    const result = await run(f);
    const body = JSON.parse(result.content[0].text) as TopicResult["details"];
    expect(body.topic_execution.analysis_guidance).toBe(f.plan.entry.text);
    expect(body.topic_execution).not.toHaveProperty("report_plan");
    expect(body.topic_execution).not.toHaveProperty("report_delivery");
    expect(f.backend.analysisBindMetrics.mock.calls[0]?.[0]).toEqual(["P"]);
    if (bounded) expect(body.notice).toContain("模型展示超过预算");
  });

  it("用户同时问变化额和增幅时，方案回执保留增幅取数指引", async () => {
    const f = fixture();
    f.request.originalMessage = "甲行和乙行的余额分别同比增加多少元、增长百分之几？";
    const result = await run(f);
    const { interpretation } = JSON.parse(result.content[0].text);
    expect(interpretation).not.toContain("无需增速");
    expect(interpretation).toContain("正式增幅指标");
    expect(f.backend.analysisBindMetrics).toHaveBeenCalledWith(["P"], expect.anything());
  });

  it("跨行结果超限时仍展示全范围正式排名和有效家数，含重点机构以外的指标", async () => {
    const f = fixture();
    const orgs = Array.from({length: 24}, (_, i) => `org-${i}`);
    const items = ["P", "N"].map(code => ({...metric, code, name: code, binding_ref: `signed:${code}`}));
    f.backend.analysisBindMetrics.mockResolvedValue({items});
    f.backend.knowledgeAnalysisPlan.mockResolvedValue({version: f.plan.version, entry: {
      ...f.plan.entry, metric_codes: ["P", "N"], query_policy: {
        date_policy: "per_metric_latest", core_metric_codes: [], rank_metric_codes: ["P"], compare_pairs: [],
      },
    }});
    const available = orgs.slice(0, -1), subject = available.at(-1)!;
    const facts = items.flatMap(item => available.map((org, i) => ({
      ...f.source.evidence_items[0], ref: `${item.code}-${org}`, metric_code: item.code, org_code: org,
      value: String(item.code === "N" ? -i : i), display: "明细".repeat(1400),
    })));
    f.execute.mockResolvedValue({content: [], details: {...f.source, org_codes: orgs, org_names: orgs,
      metric_descriptors: items, evidence_items: [...facts, {type: "observation", judgment_kind: "ranking",
        rank: 1, position: "bottom", org_code: subject, date: "2026-07-31", ref: "rank-N",
        display: "同日23家有数机构中后序第1位", input_refs: available.map(org => `N-${org}`)}],
    }});
    const result = await run(f);
    const body = JSON.parse(result.content[0].text);
    expect(body.notice).toContain("模型展示超过预算");
    expect(body.projection).toMatchObject({queried_orgs: 24, displayed_orgs: 5});
    expect(body.distribution).toEqual(expect.arrayContaining([expect.objectContaining({
      metric_code: "N", date: "2026-07-31", valid_orgs: 23,
    })]));
    expect(body.first_ranks).toEqual([expect.objectContaining({metric_code: "N", org_code: subject, position: "bottom", ref: expect.any(String)})]);
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThan(64_000);
  });

  it("同轮已完成的查询沿用原回执和方案说明", async () => {
    const f = fixture();
    const first = await run(f);
    f.messages.push(message(first.details));
    const reused = await run(f);
    expect(reused.details.kind).toBe("inquiry_query_reuse");
    expect(reused.details.topic_execution).toEqual(first.details.topic_execution);
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it("同轮复用已有主题取数时可声明归因，保留本轮实际目标和原问题", async () => {
    const f = fixture({layout: false});
    f.request.originalMessage = "为什么啊";
    f.request.inquiryTargetContext = {version: 1};
    const target = {...previous, operationId: f.request.operationId, sourceQuestion: f.request.originalMessage};
    f.execute.mockResolvedValueOnce({content: [], details: {...f.source, inquiry_target_snapshot: target}});
    const first = await run(f);
    f.messages.push(message(first.details));
    const repeated = await run(f, {...args, attribution_request: true});
    expect(repeated.details).toMatchObject({
      kind: "inquiry_query_reuse", inquiry_attribution_request: "为什么啊", inquiry_target_snapshot: target,
    });
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it.each(["missing", "different"] as const)("同轮主题回执对应的来源%s时重新取数", async (scenario) => {
    const f = fixture();
    const first = await run(f);
    f.messages.push(message(first.details));
    const otherSource = { ...f.source, run_ref: "another-run" };
    f.request.answerEvidence = () =>
      Promise.resolve(scenario === "different" ? [{ ref: "e1", evidence: otherSource }] : []);
    const result = await run(f);
    expect(result.details.kind).toBe("analysis_evidence");
    expect(f.execute).toHaveBeenCalledTimes(2);
  });

  it("复用已核验结果时保留本次方案说明", async () => {
    const f = fixture({ reuse: true });
    const result = await run(f);
    expect(result.details.topic_execution.analysis_guidance).toBe(f.plan.entry.text);
    expect(result.details.topic_execution).not.toHaveProperty("report_plan");
  });

  it("上一用户轮的相同主题回执不能自动成为当前轮已完成方案", async () => {
    const f = fixture();
    const first = await run(f);
    f.messages.push(message(first.details), user());
    await run(f);
    expect(f.execute).toHaveBeenCalledTimes(2);
  });
});

describe("运行中的查询方案", () => {
  it.each(["corrected", "contains"])("共同日不能用 %s 的机构补齐范围，不能改成单机构策略", async kind => {
    const f = fixture({layout: false});
    f.request.originalMessage = "甲行和乙杭共同有数据的最近一期";
    const policy = {date_policy: "common_core_snapshot", single_org_date_policy: "per_metric_latest",
      core_metric_codes: ["P"], rank_metric_codes: [], compare_pairs: []};
    f.backend.knowledgeAnalysisPlan.mockResolvedValue({...f.plan, entry: {...f.plan.entry, query_policy: policy}});
    const resolve = vi.fn().mockResolvedValue({status: "resolved", value: {codes: ["A","B"], names: ["甲行","乙行"]},
      metadata: {source_codes: ["A","B"], members: [
        {rawValueIndex:0,rawValue:"甲行",name:"甲行",code:"A",match_kind:"exact",status:"resolved",source_excerpt:"甲行"},
        {rawValueIndex:1,rawValue:"乙杭",name:"乙行",code:"B",match_kind:kind,status:"resolved",source_excerpt:"乙杭"},
      ]}});
    const availability = vi.fn().mockResolvedValue({groups: [{dates: ["2026-07-31"]}], has_more: false});
    Object.assign(f.backend,{resolveBusinessField:resolve,dataAvailability:availability});
    const result = await run(f, {...args, org_names:["甲行","乙杭"], date:"latest"});
    expect(result.details.code).toBe("TOPIC_SCOPE_UNRESOLVED");
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith("organization", ["甲行","乙杭"], expect.anything(), undefined,
      expect.objectContaining({source_question:f.request.originalMessage}));
    expect(availability).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each([false, true])("有机构缺口的主题执行和复用保持部分状态，复用=%s", async reuse => {
    const f = fixture({reuse});
    f.execute.mockResolvedValue({content: [], details:{
      ...(reuse ? {kind:"inquiry_query_reuse", status:"succeeded"} : f.source),
      complete:false, result_completeness: reuse ? "partial" : "complete", unresolved_org_notice: "仍有机构待确认",
    }});
    const result = await run(f);
    expect(result.details.topic_execution).toMatchObject({completed:false});
    expect(JSON.parse(result.content[0].text)).toMatchObject({topic_execution: {completed:false},
      result_completeness: "partial", unresolved_org_notice: "仍有机构待确认"});
  });

  it("超出模型展示预算时保留未核实机构，不能把已查子集当作完整排名范围", async () => {
    const f = fixture();
    f.execute.mockResolvedValue({content: [], details: {...f.source, complete: false, result_completeness: "complete",
      org_codes: Array.from({length: 24}, (_, i) => String(i)), limitations: ["x".repeat(65_000)],
      unresolved_org_notice: "远方行待确认"}});
    const result = await run(f);
    expect(JSON.parse(result.content[0].text)).toMatchObject({topic_execution: {completed:false},
      result_completeness: "partial", unresolved_org_notice: "远方行待确认", projection: {queried_orgs: 24}});
    expect(result.content[0].text.length).toBeLessThan(64_000);
    expect(result.content[0].text).not.toMatch(/主题查询已完成|先统计完整范围|first_ranks/);
  });

  it("同名方案按各自保存的核心指标取共同日，核心未绑定时不能缩小范围", async () => {
    const f = fixture({layout: false});
    const { id, title, text } = f.plan.entry;
    const entry = { id, title, text, enabled: true, batch_query_enabled: true, metric_codes: ["P", "N"] };
    const policy = { date_policy: "common_core_snapshot", single_org_date_policy: null,
      core_metric_codes: ["N"], rank_metric_codes: [], compare_pairs: [] };
    const resolveOrg = vi.fn().mockResolvedValue({status: "resolved", value: {codes: ["A", "B"], names: ["甲行", "乙行"]}});
    const availability = vi.fn().mockResolvedValue({groups: [{dates: ["2026-07-31"]}], has_more: false});
    Object.assign(f.backend, {resolveBusinessField: resolveOrg, dataAvailability: availability});
    f.backend.knowledgeAnalysisPlan.mockResolvedValueOnce({version: f.plan.version, entry});
    await run(f, {...args, date: "latest"});
    expect(availability).not.toHaveBeenCalled();
    expect(f.execute.mock.calls[0]?.[1]).toMatchObject({date: "latest"});
    const other = {...entry, id: "other-id", query_policy: policy};
    f.backend.knowledgeAnalysisPlan.mockResolvedValue({version: "b".repeat(64), entry: other});
    const invalid = await run(f, {...args, topic_id: other.id, date: "latest"});
    expect(invalid.details.code).toBe("TOPIC_BINDING_UNAVAILABLE");
    expect(availability).not.toHaveBeenCalled();
    expect(f.execute).toHaveBeenCalledTimes(1);
    f.backend.analysisBindMetrics.mockResolvedValue({items: [metric, {...metric, code: "N", binding_ref: "signed:N"}]});
    await run(f, {...args, topic_id: other.id, date: "latest"});
    expect(availability.mock.calls[0]?.[0]).toMatchObject({metric_codes: ["N"], org_codes: ["A", "B"]});
    expect(f.execute.mock.calls[1]?.[1]).toMatchObject({date: "2026-07-31"});
  });

  it("改动方案重点指标和比较组后，查询得到的展示机构和比较随之变化", async () => {
    const f = fixture({layout: false});
    const codes = ["P", "N"], orgs = Array.from({length: 24}, (_, index) => `org-${index}`);
    const items = codes.map(code => ({code, name: code, unit: "元", binding_ref: `signed:${code}`}));
    f.backend.analysisBindMetrics.mockResolvedValue({items});
    f.execute.mockResolvedValue({content: [], details: {
      ...f.source, org_codes: orgs, org_names: orgs, metric_descriptors: items,
      evidence_items: items.flatMap(item => orgs.map((org, index) => {
        const value = String(item.code === "P" ? index : orgs.length - index);
        return {...f.source.evidence_items[0], ref: `${item.code}-${org}`, metric_code: item.code, org_code: org,
          unit: "元", value, display: value + "元"};
      })),
    }});
    for (const ranked of codes) {
      const selectedPairs = ranked === "N" ? [["P", "N"]] : [];
      f.backend.knowledgeAnalysisPlan.mockResolvedValue({version: f.plan.version, entry: {
        ...f.plan.entry, metric_codes: codes, query_policy: {date_policy: "per_metric_latest",
          core_metric_codes: [], rank_metric_codes: [ranked], compare_pairs: selectedPairs},
      }});
      const result = await run(f);
      const body = JSON.parse(result.content[0].text) as {
        profiles: {org_code: string}[]; rankings: {metric_code: string}[]; comparisons: unknown[];
      };
      const expectedOrgs = ranked === "P" ? orgs.slice(0, 5) : orgs.slice(-5).reverse();
      expect(body.profiles.map(profile => profile.org_code)).toEqual(expectedOrgs);
      expect(body.rankings.map(ranking => ranking.metric_code)).toEqual([ranked]);
      expect(body.comparisons).toHaveLength(selectedPairs.length * 5);
    }
  });
});
