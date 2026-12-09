import { Type } from "@earendil-works/pi-ai";
import type { AgentHarnessTool, AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { currentTurnEvidence } from "../src/answerEvidence.js";
import type { BackendClient } from "../src/backendClient.js";
import type { AskMetricRequestContext } from "../src/requestContext.js";
import { selectedReportPlan, type SelectedReportPlan } from "../src/inquiry/reportFormat.js";
import { knowledgeTopicRegistry, readKnowledgePlan } from "../src/inquiry/topics/knowledge.js";
import { loadTopicRegistry, validateTopicRegistry } from "../src/inquiry/topics/registry.js";
import { createTopicQueryTool } from "../src/inquiry/topics/tool.js";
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
    topic_execution: { report_plan?: SelectedReportPlan; report_delivery?: string };
  };
}

async function run(setup: ReturnType<typeof fixture>, input: object = args) {
  return (await runTool(setup.tool, input, setup.request)) as TopicResult;
}

function fixture(
  options: { managed?: boolean; bounded?: boolean; reuse?: boolean; layout?: boolean } = {},
) {
  const definition = {
    id: "finance",
    name: "报告",
    description: "按方案逐节分析。",
    ...(options.layout === false ? {} : { report_layout: layout() }),
    metric_keys: ["balance"],
    core_keys: ["balance"],
    rank_keys: ["balance"],
    date_policy: "per_metric_latest",
  };
  const registry = validateTopicRegistry({
    ...loadTopicRegistry(),
    version: "registry-v1",
    limits: { ...loadTopicRegistry().limits, max_model_bytes: options.bounded ? 4000 : 64000 },
    metrics: { balance: { key: "balance", ...metric, change: "value" } },
    topics: [definition],
  });
  const plan = {
    version: "a".repeat(64),
    entry: {
      id: definition.id,
      title: definition.name,
      text: definition.description,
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
    org_names: [options.bounded ? "甲行".repeat(3000) : "甲行", "乙行"],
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
  const tool = createTopicQueryTool(query, options.managed ? undefined : registry);
  return { registry, plan, source, messages, backend, request, execute, tool };
}

describe("主题报告方案执行快照", () => {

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

  it("按方案查询同样传递本轮明确提出的归因子问", async () => {
    const f = fixture({layout: false});
    f.request.originalMessage = "规模有什么变化，增长从哪里来？";
    f.request.inquiryTargetContext = { version: 1 };
    await run(f, { ...args, attribution_request: "增长从哪里来" });
    expect(f.execute.mock.calls[0]?.[1]).toMatchObject({
      target_change: { mode: "new", attribution_request: "增长从哪里来" },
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

  it("旧后端仅返回授权机构不构成范围依据；普通无布局主题保留原有接口", async () => {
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
    expect(regular.execute).toHaveBeenCalledOnce();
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

  it("已有主体的全辖排名只用成员作对照，报告方案快照仍绑定本轮主体", async () => {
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
    expect(r.details.topic_execution.report_plan?.org_codes).toEqual(["A"]);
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

  it("正式方案读取布局但不扩展基础指标，并拒绝非法章节身份", () => {
    const f = fixture({ managed: true });
    const plan = readKnowledgePlan(f.plan, "finance");
    const compiled = knowledgeTopicRegistry(plan, { items: [metric] }, loadTopicRegistry());
    expect(compiled.registry?.topics[0]?.report_layout).toEqual(layout());
    expect(Object.values(compiled.registry!.metrics).map((item) => item.code)).toEqual(["P"]);
    const invalid = structuredClone(f.plan);
    invalid.entry.report_layout!.sections[1]!.id = "balance";
    expect(() => readKnowledgePlan(invalid, "finance")).toThrow("INVALID_KNOWLEDGE_ANALYSIS_PLAN");
  });

  it.each([false, true])("正常和有界投影均公开固定布局及报告引导：bounded=%s", async (bounded) => {
    const f = fixture({ bounded });
    const result = await run(f);
    const body = JSON.parse(result.content[0].text) as TopicResult["details"];
    const snapshot = result.details.topic_execution.report_plan!;
    expect(snapshot).toEqual({
      id: "finance",
      version: "registry-v1",
      text: "按方案逐节分析。",
      report_layout: layout(),
      org_codes: ["A", "B"],
    });
    expect(body.topic_execution.report_plan).toEqual(snapshot);
    expect(body.topic_execution.report_delivery).toContain("analysis_answer.report");
    expect(body.topic_execution.report_delivery).toContain("section_id");
    if (bounded) expect(body.notice).toContain("模型展示超过预算");
    f.registry.topics[0]!.report_layout!.sections[0]!.title = "后续配置";
    f.source.org_codes.push("C");
    expect(snapshot.report_layout.sections[0]?.title).toBe("规模");
    expect(snapshot.org_codes).toEqual(["A", "B"]);
  });

  it("管理方案保留后端条目版本，补查码不进入正式绑定请求", async () => {
    const f = fixture({ managed: true });
    const result = await run(f);
    expect(result.details.topic_execution.report_plan?.version).toBe(f.plan.version);
    expect(f.backend.analysisBindMetrics.mock.calls[0]?.[0]).toEqual(["P"]);
  });

  it("主题重复执行沿用本轮原快照和实际机构，即使无需重新注入证据", async () => {
    const f = fixture();
    const first = await run(f);
    f.messages.push(message(first.details));
    const reused = await run(f);
    expect(reused.details.kind).toBe("inquiry_query_reuse");
    expect(reused.details.topic_execution.report_plan).toEqual(
      first.details.topic_execution.report_plan,
    );
    expect(selectedReportPlan([...f.messages, message(reused.details)])?.org_codes).toEqual([
      "A",
      "B",
    ]);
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

  it("底层查询复用仍从真实来源取得机构范围和本次布局", async () => {
    const f = fixture({ reuse: true });
    const result = await run(f);
    expect(result.details.topic_execution.report_plan?.org_codes).toEqual(["A", "B"]);
    expect(result.details.topic_execution.report_plan?.report_layout).toEqual(layout());
  });

  it("上一用户轮的相同主题回执不能自动成为当前轮已完成方案", async () => {
    const f = fixture();
    const first = await run(f);
    f.messages.push(message(first.details), user());
    expect(selectedReportPlan(f.messages)).toBeUndefined();
    await run(f);
    expect(f.execute).toHaveBeenCalledTimes(2);
  });

  it("无布局补查保持原回执，不覆盖已选主报告", async () => {
    const main = fixture();
    const first = await run(main);
    const supplement = fixture({ layout: false });
    const second = await run(supplement);
    expect(second.details.topic_execution).not.toHaveProperty("report_plan");
    expect(second.details.topic_execution).not.toHaveProperty("report_delivery");
    expect(selectedReportPlan([user(), message(first.details), message(second.details)])).toEqual(
      first.details.topic_execution.report_plan,
    );
  });
});
