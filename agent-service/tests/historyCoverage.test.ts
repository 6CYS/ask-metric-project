import { diagnosticToolInput } from "../src/toolAudit.js";
import { markPartialAnalysisReport } from "../src/tools/partialAnalysis.js";
import { matchesCalculation, truncatedInteger } from "../src/inquiry/topics/decimal.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { scopeAvailable, verifyTurnSources } from "../src/semantic-task/contextMemory.js";
import { MemoryCommandBridge, testRequestContext } from "../src/tools/testUtils.js";
import { describe, expect, it } from "vitest";
import { authorizedSender, createHistoryAuthorizer, redactInaccessibleHistory } from "../src/routes.js";
import type { ProjectedMessage } from "../src/sessionProjection.js";
import type { BackendClient } from "../src/backendClient.js";

const day = "2026-08-31";
const time = { date_selection: "exact", start: day, end: day };
const measure = { metric_code: "deposit", comparisons: ["mom", "ytd"] };
const target = {
  version: 1,
  operationId: "op",
  ref: "target:op",
  topic: "存款",
  sourceQuestion: "甲乙两行存款比上月和年初分别变了多少",
  organizations: { codes: ["A", "B"], names: ["甲行", "乙行"] },
  required_metrics: [measure],
  time,
};
const query = {
  kind: "analysis_evidence",
  status: "succeeded",
  org_codes: ["A"],
  tasks: [{ task_id: "t", result_id: "r", status: "succeeded" }],
  inquiry_target_snapshot: target,
};
const observation = { ...measure, org_codes: ["A", "B"], dates: [day] };
const coverage = {
  target_ref: "target:op",
  requested_time: time,
  required_observations: [observation],
  covered_org_codes: ["A"],
  missing_org_codes: ["B"],
  missing_org_names: ["乙行"],
  missing_queries: [{ org_code: "B", org_name: "乙行", time, metric_codes: ["deposit"] }],
  complete: false,
};
it("目标审计区分默认选择、明确发布值和原值比较，只留关系计数", () => {
  const input = diagnosticToolInput({
    target_change: {required_metrics: [
      {...measure, comparison_role: "difference", relation: "direction"},
      {...measure, comparison_basis: "published"},
      {...measure, comparison_basis: "period_values"},
      {metric_code: "deposit", relation: "order"},
      {metric_code: "deposit", relation: "trend"},
    ]},
  });
  expect(JSON.parse(input.json)).toMatchObject({coverage: {
    metrics: 5, direction: 1, order: 1, trend: 1, published: 1, period_values: 1, automatic: 1,
  }});
  expect(input.json).not.toContain("deposit");
});

const failure = {
  kind: "analysis_answer",
  status: "ARGUMENT_ERROR",
  error_code: "INQUIRY_TARGET_INCOMPLETE",
  validation_stage: "prerequisite",
  retryable: true,
  target_coverage: coverage,
};

function tool(name: string, details: unknown): Extract<ProjectedMessage, { role: "tool" }> {
  return {
    role: "tool",
    tool: name,
    tool_call_id: name,
    entry_id: "live",
    timestamp: null,
    is_error: name === "analysis_answer",
    details,
  };
}
const first = tool("metric_query", query);
const retry = tool("analysis_answer", failure);

function backend(
  codes = ["A", "B"],
  result = "r",
): Pick<BackendClient, "getTask" | "resolveBusinessField"> {
  return {
    getTask(task_id) {
      return Promise.resolve({
        task_id,
        conversation_id: "session",
        version: 1,
        status: "SUCCEEDED" as const,
        result: { result_id: result, row_count: 1 },
      });
    },
    resolveBusinessField(_field, requested) {
      return Promise.resolve({
        status: "resolved" as const,
        value: { codes: requested.filter((code) => codes.includes(code)) },
      });
    },
  };
}

describe("未完成的比较目标与真实结果分别核验", () => {
  it("终态按当前授权复核，实时复核成功不赋予后续快照访问权", async () => {
    const permitted = ["A", "B"];
    const authorize = createHistoryAuthorizer(backend(permitted));
    await authorize([first]);
    permitted.length = 0;
    authorize.refresh();
    const safe = await redactInaccessibleHistory([first], authorize);
    expect(safe[0]).toMatchObject({details: {history_redacted: true, error_code: "HISTORY_PERMISSION_DENIED"}});
    expect(JSON.stringify(safe)).not.toContain("result_id");
  });

  it("逐条收到工具事件及整轮回读都保留失败原因，不把缺口当成无权数据", async () => {
    const authorize = createHistoryAuthorizer(backend());
    await authorize([first]);
    await authorize([retry]);
    const visible = await redactInaccessibleHistory(
      [first, retry],
      createHistoryAuthorizer(backend()),
    );
    expect(visible[0]).toMatchObject({ details: { tasks: [{ task_id: "t", result_id: "r" }] } });
    expect(visible[1]).toMatchObject({
      is_error: true,
      details: {
        error_code: "INQUIRY_TARGET_INCOMPLETE",
        target_coverage: { complete: false, missing_org_codes: ["B"] },
      },
    });
  });

  it("缺少的机构也须鉴权，旧结果标识不符和暂时故障分别处理", async () => {
    const messages = [first, retry];
    await expect(createHistoryAuthorizer(backend(["A"]))([first])).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      createHistoryAuthorizer(backend())([
        tool("analysis_read", { ...query, result_reused: true }),
        retry,
      ]),
    ).rejects.toMatchObject({ status: 409 });
    await expect(createHistoryAuthorizer(backend(["A"]))(messages)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      createHistoryAuthorizer(backend(undefined, "changed"))(messages),
    ).rejects.toMatchObject({ status: 409 });
    const offline = createHistoryAuthorizer({
      ...backend(),
      resolveBusinessField() {
        return Promise.resolve({ status: "temporary_error" as const });
      },
    });
    await expect(offline(messages)).rejects.toMatchObject({ status: 503 });
  });

  it.each([
    [
      "待查指标漂移",
      { missing_queries: [{ ...coverage.missing_queries[0], metric_codes: ["another"] }] },
    ],
    ["错误目标", { target_ref: "target:other" }],
    ["越界机构", { required_observations: [{ ...observation, org_codes: ["C"] }] }],
    ["声明夹带事实", { required_observations: [{ ...observation, rows: [{ value: 10 }] }] }],
    [
      "比较结果冒充期间",
      { required_observations: [{ ...observation, comparisons: [{ value: 10 }] }] },
    ],
    ["错期", { required_observations: [{ ...observation, dates: ["2026-07-31"] }] }],
    ["无归属的旁路结果", { payloads: [{ comparisons: [{ value: 10 }] }] }],
  ])("拒绝%s", async (_, change) => {
    const invalid = tool("analysis_answer", {
      ...failure,
      target_coverage: { ...coverage, ...change },
    });
    await expect(createHistoryAuthorizer(backend())([first, invalid])).rejects.toMatchObject({
      status: 409,
    });
  });

  it("没有对应目标的独立回执和未知包装中的事实仍受限", async () => {
    const authorize = createHistoryAuthorizer(backend());
    await expect(
      authorize([
        first,
        tool("analysis_answer", { ...failure, protocol_version: 2, aux: { comparisons: [1] } }),
      ]),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      authorize([tool("metric_query", { ...query, execution_turn_id: "other" }), retry]),
    ).rejects.toMatchObject({ status: 409 });
    const altered = { ...time, rows: [{ value: 2 }] };
    await expect(
      authorize([
        tool("metric_query", { ...query, inquiry_target_snapshot: { ...target, time: altered } }),
        tool("analysis_answer", {
          ...failure,
          target_coverage: { ...coverage, requested_time: altered },
        }),
      ]),
    ).rejects.toMatchObject({ status: 409 });
    await expect(authorize([retry])).rejects.toMatchObject({ status: 409 });
    await expect(authorize([first, tool("other", { wrapper: failure })])).rejects.toMatchObject({
      status: 409,
    });
    await expect(authorize([first, tool("other", { comparisons: ["mom"] })])).rejects.toMatchObject(
      { status: 409 },
    );
  });
});

describe("进入模型前逐项核实成功证据和失败状态", () => {
  const source = {
    ...query,
    execution_turn_id: "op",
    conversation_id: "session",
    evidence_items: [{ type: "fact", ref: "x", fact_id: "fact:t:0:metric_value", value: "12" }],
  };
  const failed = {
    ...query,
    tasks: [{ task_id: "f", status: "failed", data_availability: { status: "unknown" } }],
    rows: [],
    row_count: 0,
    evidence_items: [{ type: "gap", ref: "g1", missing_task_id: "f" }],
  };
  const entry = (details: unknown): AgentMessage => ({
    role: "toolResult",
    toolName: "metric_query",
    toolCallId: "c",
    timestamp: 0,
    isError: false,
    content: [],
    details,
  });
  const context = async () => {
    const client = backend();
    const read = client.getTask;
    client.getTask = async (id) =>
      id === "f"
        ? { task_id: id, conversation_id: "session", version: 1, status: "FAILED", result: null }
        : read(id);
    const bridge = new MemoryCommandBridge();
    await bridge.setConversationId("session");
    return testRequestContext(client as BackendClient, bridge);
  };
  it("统计机构数仅承认完整授权的同日同指标输入，历史重验错位、失败与撤权", async () => {
    const point = {...source.evidence_items[0],role:"current",metric_code:"deposit",date:day,org_code:"A"};
    const sample = {ref:"x",metric_code:"deposit",date:day,value:1,unit:"家",input_refs:["x"]};
    const spec = {metric_codes:["deposit"], org_codes:["A"], time:{start:day,end:day}};
    const task = {...source.tasks[0], truncated:false, request:spec};
    const receipt = {...source, complete:true, actual_dates:[day], tasks:[task],
      evidence_items:[point], sample_counts:[sample]};
    const authorize = createHistoryAuthorizer(backend());
    await authorize([tool("metric_query",receipt)]);
    for (const patch of [
      {org_codes:["A","A"]},
      {evidence_items:[{...point, fact_id:"fact:t:0:base_value"}]},
      {evidence_items:[point,{...point,ref:"y",fact_id:"fact:t:0:current_value",value:"14"}]},
      {withdrawn_refs:["x"]},{actual_dates:[]},{inquiry_issues:[{}]},
      ...[{org_codes:["B"]},{metric_codes:["other"]},{time:{start:day,end:"2026-08-30"}}]
        .map(delta => ({tasks:[{...task,request:{...spec,...delta}}]}))]) {
      const changed = {...receipt,...patch};
      await expect(authorize([tool("metric_query",changed)])).rejects.toMatchObject({status:409});
      await expect(verifyTurnSources(await context(),[entry(changed)],"op")).rejects.toThrow("HISTORY_SCOPE_UNAVAILABLE");
    }
    const client = backend();
    const get = client.getTask;
    client.getTask = async id => {
      const read = await get(id);
      return {...read,result:{...read.result,truncated:true}};
    };
    await expect(createHistoryAuthorizer(client)([tool("metric_query",receipt)])).rejects.toMatchObject({status:409});
    const req = await context();
    req.backend.getTask = client.getTask;
    await expect(verifyTurnSources(req,[entry(receipt)],"op")).rejects.toThrow("HISTORY_SCOPE_UNAVAILABLE");
    for (const patch of [{value:2},{unit:"户"},{date:"2025-10-31"},{metric_code:"unrelated"},
      {input_refs:["other"]},{rows:[{}]}]) {
      const changed = {...receipt,sample_counts:[{...sample,...patch}]};
      await expect(authorize([tool("metric_query",changed)])).rejects.toMatchObject({status:409});
    }
    await expect(authorize([tool("metric_query",{...failed,sample_counts:[sample]})])).rejects.toMatchObject({status:409});
    const blocked = await redactInaccessibleHistory([tool("metric_query",receipt)],createHistoryAuthorizer(backend([])));
    expect(JSON.stringify(blocked)).not.toContain("sample_counts");
  });

  it("十一项实时核验后独立复核模型上下文，有界并发并核实变更和跨轮撤权", async () => {
    const request = await context();
    const read = request.backend.getTask.bind(request.backend);
    let active = 0,
      peak = 0,
      calls = 0;
    const tasks = Array.from({ length: 11 }, (_, i) => {
      const task_id = "t" + i;
      return {
        ...source,
        tasks: [{ task_id, result_id: "r", status: "succeeded" }],
        rows: [
          { task_id, org_code: "A", metric_value: "12元", metric_code: "deposit", stat_date: day },
        ],
        evidence_items: [
          {
            ref: "x" + i,
            type: "fact",
            fact_id: "fact:" + task_id + ":0:metric_value",
            value: "12",
            display: "12元",
            org_code: "A",
            metric_code: "deposit",
            date: day,
          },
        ],
      };
    });
    request.backend.getTask = async (id) => {
      active++;
      peak = Math.max(peak, active);
      calls++;
      try {
        return await read(id);
      } finally {
        active--;
      }
    };
    const authorize = createHistoryAuthorizer(request.backend);
    for (const task of tasks) await authorize([tool("metric_query", task)]);
    expect(calls).toBe(tasks.length);
    const history = tasks.map(entry);
    await verifyTurnSources(request, history, "op");
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(tasks.length);
    expect(calls).toBe(22);
    await verifyTurnSources(request, history, "op");
    expect(calls).toBe(22);
    const changed = tasks.map((task) =>
      entry({ ...task, tasks: task.tasks.map((item) => ({ ...item, result_id: "other" })) }),
    );
    await expect(verifyTurnSources(request, changed, "op")).rejects.toThrow(
      "HISTORY_SCOPE_UNAVAILABLE",
    );
    const next = await context();
    next.backend.getTask = () => Promise.reject(new Error("revoked"));
    await expect(verifyTurnSources(next, history, "op")).rejects.toThrow("revoked");
  });

  it("旧历史预热的机构范围不能替代本轮新增任务的权限", async () => {
    const request = await context();
    const turn = [entry(source)];
    expect(await scopeAvailable(request, ["A"])).toBe(true);
    expect(await scopeAvailable(request, ["A", "B"])).toBe(true);
    request.backend.resolveBusinessField = backend([]).resolveBusinessField;
    await expect(verifyTurnSources(request, turn, "op")).rejects.toThrow(
      "HISTORY_SCOPE_UNAVAILABLE",
    );
  });
  it("上下文与回放一致拒绝缺少会话身份的成功任务和未明确空结果的失败任务", async () => {
    for (const detail of [source, failed]) {
      const request = await context();
      const read = request.backend.getTask.bind(request.backend);
      request.backend.getTask = async (id) => {
        const saved = await read(id);
        if (id !== "f") return { ...saved, conversation_id: "" };
        delete saved.result;
        return saved;
      };
      await expect(verifyTurnSources(request, [entry(detail)], "op")).rejects.toThrow(
        "HISTORY_SCOPE_UNAVAILABLE",
      );
    }
  });
  it("独立成败的先后顺序不影响取用", async () => {
    for (const turn of [
      [source, failed],
      [failed, source],
    ])
      await expect(
        verifyTurnSources(await context(), turn.map(entry), "op"),
      ).resolves.toBeUndefined();
  });
  it.each([true, false])("历史只从成功来源重建部分报告，先失败=%s", async (failedFirst) => {
    const approved = { ...source, run_ref: "ok" };
    const report = {
      kind: "business_report",
      status: "succeeded",
      answer_policy: "verified_report_v1",
      partial_analysis: true,
      public_answer: "可独立交付的部分。",
      org_codes: ["A"],
      tasks: approved.tasks,
      run_refs: ["ok"],
      execution_turn_id: "op",
      report: { summary: "可独立交付的部分。" },
    };
    const make = (details: unknown): ProjectedMessage[] => [
      { role: "user", text: "问题", request_id: "req", entry_id: "u", timestamp: null },
      ...[...(failedFirst ? [failed, approved] : [approved, failed])].map((value, i) => ({
        ...tool("metric_query", value),
        entry_id: "q" + i,
        tool_call_id: "query" + i,
      })),
      { ...tool("analysis_answer", details), is_error: false, entry_id: "report" },
      {
        role: "assistant",
        text: "旧正文不得透传",
        entry_id: "report:answer",
        timestamp: null,
        tools: [],
      },
    ];
    const client = (await context()).backend;
    const project = (details: unknown) =>
      redactInaccessibleHistory(make(details), createHistoryAuthorizer(client));
    // 终态持久化回读产生新对象。首快照的授权和旧回执身份都不能用于重建终态。
    const events: { type: string; data: Record<string, unknown> }[] = [];
    const authorize = createHistoryAuthorizer(client);
    const send = authorizedSender(authorize, (type, data) => Promise.resolve(events.push({type, data})));
    await send("snapshot", {messages: make(report), running: true, operation_id: "op"});
    await send("snapshot", {messages: structuredClone(make(report)), running: false});
    expect(events.at(-1)?.data.messages).toMatchObject([
      {}, {}, {}, {details: report}, {text: report.public_answer},
    ]);
    const replay = authorizedSender(authorize, (type, data) => Promise.resolve(events.push({type, data})));
    await replay("snapshot", {messages: make(report), running: true, operation_id: "op"});
    const body = {entry_id: "live:analysis_answer", text: report.public_answer};
    replay.beginBatch();
    await replay("message_done", body, structuredClone(make(report)));
    expect(events.at(-1)).toMatchObject({type: "message_done", data: body});
    const resolve = client.resolveBusinessField.bind(client);
    client.resolveBusinessField = backend([]).resolveBusinessField;
    replay.beginBatch();
    await replay("message_done", body, structuredClone(make(report)));
    client.resolveBusinessField = resolve;
    expect(events.at(-1)).toMatchObject({type: "error", data: {code: "HISTORY_PERMISSION_DENIED"}});
    const safe = await project(report);
    expect(safe[0]).toMatchObject({ request_id: "req" });
    expect(safe.at(-1)).toMatchObject({ text: report.public_answer });
    expect(safe.at(-2)).toMatchObject({ details: report });
    expect(JSON.stringify(safe)).not.toContain("旧正文");
    const summary = "口径限制。\n\n独立结论。";
    const ordered = { ...report, public_answer: summary, report: { summary } };
    expect((await project(ordered)).at(-1)).toMatchObject({ text: summary });
    const reversed = "独立结论。\n\n口径限制。";
    expect(JSON.stringify(await project({ ...ordered, public_answer: reversed }))).not.toContain(
      "独立结论",
    );
    const section = { title: "复核", text: "已核实内容。" };
    const extra = {
      ...report,
      public_answer: "范围。\n\n" + summary + "\n\n**复核**\n\n已核实内容。",
      report: { summary, presentation: { scope: "范围。" }, sections: [section] },
    };
    for (const reason of ["model_timeout", "action_incomplete"] as const) {
      for (const gaps of [
        [],
        ["范围。"],
        ["第一项。\n\n第二项。"],
        ["范围。", "第一项。\n\n第二项。"],
        ["第一项。\n\n第二项。", "范围。"],
      ]) {
        const marked = markPartialAnalysisReport({ ...extra, gaps }, reason);
        expect((await project(marked)).at(-1)).toMatchObject({ text: marked.public_answer });
      }
    }
    expect(safe[failedFirst ? 1 : 2]).toMatchObject({
      is_error: true,
      details: { error_code: "QUERY_EXECUTION_FAILED" },
    });
    for (const bad of [
      { run_refs: ["foreign"] },
      { tasks: failed.tasks },
      { org_codes: ["B"] },
      { tasks: [...approved.tasks, ...failed.tasks] },
      { partial_analysis: false },
    ]) {
      expect(JSON.stringify(await project({ ...report, ...bad }))).not.toContain(
        report.public_answer,
      );
    }
  });
  it("复用标记只允许来源摘要，不能携带完整的旧操作结果", async () => {
    for (const original of [
      { ...source, scope_id: "old" },
      { ...source, conversation_id: "other" },
      source,
    ]) {
      const reuse = { kind: "inquiry_query_reuse", status: "succeeded", source: original };
      const batch = { kind: "semantic_results", status: "succeeded", results: [reuse] };
      await expect(verifyTurnSources(await context(), [entry(batch)], "op")).rejects.toThrow(
        "HISTORY_SCOPE_UNAVAILABLE",
      );
      await expect(
        createHistoryAuthorizer(backend())([tool("metric_query", batch)]),
      ).rejects.toMatchObject({ status: 409 });
    }
  });
  it.each([
    {
      evidence_items: [
        ...source.evidence_items,
        ...failed.evidence_items,
        { ref: "y", type: "calculation", input_refs: ["g1"] },
      ],
    },
    {
      evidence_items: [
        ...source.evidence_items,
        { type: "calculation", ref: "calc", input_refs: [] },
      ],
    },
    { evidence_items: [...source.evidence_items, { type: "calculation", ref: "calc" }] },
    { evidence_items: [...source.evidence_items, { type: "gap", ref: "x" }] },
    { evidence_items: [{ ...source.evidence_items[0], result_id: "foreign" }] },
    { evidence_items: [{ ...source.evidence_items[0], task_id: "f" }] },
    { observations: [{ fact_refs: ["fact:f:0:metric_value"] }] },
    { evidence_items: [{ type: "fact", fact_id: "fact:t:bad:metric_value" }] },
    { evidence_items: [{ type: "fact", fact_id: "fact:t:1:metric_value" }] },
    { evidence_items: [], rows: [{ metric_value: "12" }] },
  ])("混合任务的每条依赖都必须有成功来源 %#", async (change) => {
    const mixed = { ...source, tasks: [...source.tasks, ...failed.tasks], ...change };
    const request = await context();
    await expect(verifyTurnSources(request, [entry(mixed)], "op")).rejects.toThrow(
      "HISTORY_SCOPE_UNAVAILABLE",
    );
    await expect(
      createHistoryAuthorizer(request.backend)([tool("metric_query", mixed)]),
    ).rejects.toMatchObject({ status: 409 });
  });
  it.each([
    { execution_turn_id: "old", result_reused: true },
    { scope_id: "old" },
    { conversation_id: "other" },
    { tasks: [] },
    { tasks: [{ task_id: "t", result_id: "other" }] },
    { evidence_items: [{ type: "fact", fact_id: "fact:f:0:metric_value" }] },
    { facts: [{ value: "12" }] },
  ])("不接受原生或嵌套的错配回执 %#", async (change) => {
    const invalid = { ...source, ...change };
    for (const value of [
      invalid,
      { kind: "semantic_results", results: [source], payloads: [invalid] },
    ])
      await expect(
        verifyTurnSources(await context(), [entry(value), entry(failed)], "op"),
      ).rejects.toThrow("HISTORY_SCOPE_UNAVAILABLE");
  });
});

describe("历史与实时交付共用后端十进制口径", () => {
  it("先核实运算顺序、第三项和中间舍入，再核实原值", () => {
    expect(
      matchesCalculation("reconcile", "current-base-check", ["1", "1E-61", "1"], "0E-59"),
    ).toBe(true);
    expect(
      matchesCalculation(
        "amount_difference",
        "current-base",
        ["10000000000000000.01", "10000000000000000"],
        "0.01",
      ),
    ).toBe(true);
    expect(matchesCalculation("difference", "current-base", ["4", "5"], "1")).toBe(false);
    expect(
      matchesCalculation("change_rate", "(current-base)/base", ["4", "3"], "0." + "3".repeat(60)),
    ).toBe(true);
    expect(matchesCalculation("amount_ratio", "current/base", ["1", "0"], "0")).toBe(false);
    expect(matchesCalculation("amount_ratio", "base/current", ["1", "2"], "2")).toBe(false);
    expect(truncatedInteger("-1E-7")).toBe("0");
    expect(truncatedInteger("9.1234E+3")).toBe("9123");
  });
});
