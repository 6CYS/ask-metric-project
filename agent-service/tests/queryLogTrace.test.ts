import { describe, expect, it } from "vitest";
import { diagnosticBusinessContext } from "../src/diagnosticEvidence.js";
import {
  RoundDiagnostics,
  DIAGNOSTIC_LIMITS,
  type InquiryDiagnostic,
} from "../src/inquiryDiagnostics.js";
import { queryLogTrace } from "../src/queryLogTrace.js";
import type { LogRound, LogSession } from "../src/queryLogs.js";

const identity = { session_id: "session", request_id: "second", operation_id: "operation" };

describe("问数诊断证据", () => {
  it("后台标记疑似误拦、修订和中断，不复制原文或凭模型措辞认定完成", () => {
    const trace = (...items:Record<string,unknown>[]) => queryLogTrace(items.map((details, index) => ({
      role:"tool" as const, tool:"analysis_answer", tool_call_id:String(index), timestamp:index,
      entry_id:String(index),is_error:details.status==="ARGUMENT_ERROR", details,
    })), "op");
    const soft = trace({kind:"conversation_reply",status:"answered",answer_origin:"model",
      quantity_review:true,answer:"请统一成机构全称。"});
    expect(soft?.answer_quality?.origin).toBe("模型原文");
    expect(soft?.answer_quality?.review.join("")).toContain("量词");
    expect(JSON.stringify(soft)).not.toContain("请统一成");
    const failed = {kind:"analysis_answer",status:"ARGUMENT_ERROR",error_code:"ANALYSIS_REPORT_NUMBER",final_revision:true};
    const verified = {kind:"business_report",status:"succeeded",report:{},partial_analysis:true,
      public_answer:"已核实内容",answer_origin:"model_limited"};
    expect(trace(failed, verified)?.answer_quality?.review.join("")).toContain("误拦");
    const interrupted = trace(failed, {...verified,answer_origin:"system_status",validation_failure:"ANALYSIS_REPORT_NUMBER"});
    expect(interrupted?.report_labels?.delivery).toBe("分析未完成");
    expect(interrupted?.checks.join("")).toContain("最终复核");
    const comparison = trace({...verified,report:{presentation:{changes:[{direction:"down"}]}}});
    expect(comparison?.answer_quality?.review.join("")).toContain("变化方向");
    expect(trace({...verified,answer_origin:"system_status",narrative_repaired:true})?.delivery).not.toContain("正文");
    expect(trace({...verified,history_redacted:true})).toBeUndefined();
  });
  it("正常摘要即使丢掉早期事件，也区分召回、附带、成功读取与未知用量", async () => {
    const snapshots: InquiryDiagnostic[] = [];
    const collector = RoundDiagnostics.create(
      {
        ...identity,
        model_name: "test",
        model_context_window: 10000,
        model_max_tokens: 1000,
        first_response_timeout_ms: null,
        stream_idle_timeout_ms: null,
        max_retries: 1,
        config_version: null,
        skill_version: "v1",
        topic_version: null,
        app_version: null,
      },
      (record) => {
        snapshots.push(record);
        return Promise.resolve();
      },
    );
    if (!collector) throw new Error("missing collector");
    collector.record("context.ready", {
      knowledge_revision: "rev",
      knowledge_entry_hashes: "abc",
      knowledge_matches: "metric+title",
      history_source_bytes: 0,
    });
    collector.record("skill.context", { catalog: "m1,m2", attached: "m1" });
    collector.record("skill.read", { name: "m2" }, "success");
    collector.record("context.ready", {
      knowledge_revision: "rev",
      knowledge_entry_hashes: "xyz",
      history_source_bytes: 100,
    });
    collector.startModel({});
    collector.modelUsage({
      usage_known: true,
      total_tokens: 12,
      input_tokens: 9,
      output_tokens: 3,
    });
    collector.startModel({});
    collector.modelUsage({ usage_known: false });
    for (let i = 0; i < 28; ++i) collector.record("tool.finished", { name: "query", index: i });
    expect(collector.evaluationUsage()).toMatchObject({
      model_calls: 2,
      input_tokens: 9,
      total_tokens: null,
      usage_unknown_calls: 1,
      knowledge_revision: "rev",
    });
    await collector.finish("completed");
    const result = snapshots.at(-1);
    expect(result?.capture_level).toBe("summary");
    expect(result?.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      DIAGNOSTIC_LIMITS.summaryBytes,
    );
    expect(result?.context_trace).toMatchObject({
      catalog: "m1,m2",
      attached: "m1",
      name: "m2",
      knowledge_entry_hashes: "abc",
      knowledge_matches: "metric+title",
      knowledge_changed: true,
      history_source_bytes: 0,
    });
    expect(result?.events.some((e) => e.event_type === "skill.context")).toBe(false);
  });
  it("区分有角色的基期与分析时点，屏蔽受限回执", () => {
    const details = {
      kind: "analysis_evidence",
      status: "succeeded",
      rows: [{ value_role: "比较基期", stat_date: "2025-12-31" }],
      evidence_items: [
        { type: "fact", role: "比较基期", date: "2026-01-31" },
        { type: "fact", role: "分析时点", date: "2026-02-28" },
      ],
    };
    const tool = {
      role: "tool" as const,
      tool: "metric_query",
      tool_call_id: "q",
      is_error: false,
      timestamp: 1,
      entry_id: "e",
      details,
    };
    expect(queryLogTrace([tool], "op")?.bases).toEqual(["2025-12-31", "2026-01-31"]);
    expect(
      queryLogTrace([{ ...tool, details: { ...details, history_redacted: true } }], "op"),
    ).toBeUndefined();
  });

  it("授权轮次按会话、请求与执行匹配，受限轮不还原业务目标", () => {
    const round: LogRound = {
      id: "one",
      number: 1,
      question: "前问",
      answers: [],
      status: "success",
      started_at: 1,
      ended_at: 2,
      duration_ms: 1,
      retry_count: 0,
      operation_id: "origin",
      request_id: "first",
      model: null,
      error_code: null,
      task_ids: [],
      steps: [],
      query_started: false,
      access_restricted: false,
      context: { organizations: [], dates: [], metrics: [] },
      trace: {
        ...queryLogTrace([], "origin")!,
        goal: "原目标",
        first_visible_ms: null,
        model_first_token_ms: [],
      },
    };
    const current: LogRound = {
      ...round,
      id: "two",
      number: 2,
      question: "追问",
      operation_id: "operation",
      request_id: "second",
      trace: { ...round.trace!, goal: "新目标", parent: "target:origin" },
    };
    const log: LogSession = {
      session_id: "session",
      title: "",
      created_at: 0,
      last_active_at: 2,
      legacy: false,
      rounds: [round, current],
    };
    const context = diagnosticBusinessContext(log, identity);
    expect(context.trace).toMatchObject({ goal: "新目标", parent_round: 1, parent_goal: "原目标" });
    expect(context.trace).not.toHaveProperty("parent");
    for (const key of ["request_id", "session_id", "operation_id"]) {
      expect(diagnosticBusinessContext(log, { ...identity, [key]: "other" })).toMatchObject({
        question: null,
        history: [],
        history_status: "not_recorded",
      });
    }
    round.access_restricted = true;
    expect(diagnosticBusinessContext(log, identity).trace).not.toHaveProperty("parent_goal");
    current.access_restricted = true;
    expect(diagnosticBusinessContext(log, identity).trace).toBeUndefined();
    expect(diagnosticBusinessContext(log, identity).question).toBeNull();
  });
});

describe("问数日志组合查询仅投影已授权来源", () => {
  const target = {
    version: 1,
    ref: "target:op",
    operationId: "op",
    sourceQuestion: "原问",
    topic: "核对甲行与乙行",
    organizations: { codes: ["A", "B"], names: ["甲行", "乙行"] },
    time: { date_selection: "exact", start: "2026-09-30", end: "2026-09-30" },
  };
  const result = {
    kind: "analysis_evidence",
    status: "succeeded",
    run_ref: "run:one",
    org_codes: ["A"],
    org_names: ["甲行"],
    tasks: [],
    metric_descriptors: [{ code: "M", name: "存款" }],
    actual_dates: ["2026-09-30"],
    rows: [{ stat_date: "2026-08-31", value_role: "比较基期" }],
  };
  const failed = {
    kind: "analysis_evidence",
    status: "failed",
    error_code: "QUERY_FAILED",
    org_codes: ["B"],
    org_names: ["乙行"],
    inquiry_target_snapshot: target,
  };
  const trace = (details: unknown, is_error = false) =>
    queryLogTrace(
      [
        {
          role: "tool",
          entry_id: "m",
          tool_call_id: "t",
          timestamp: 1,
          tool: "metric_query",
          details,
          is_error,
        },
      ],
      "op",
    );
  const report = {
    kind: "business_report",
    status: "succeeded",
    public_answer: "已格式化的正文",
    report: { summary: "原文", presentation: { layout: ["summary"] } },
  };
  it.each([
    [{}, "查询状态未确认 · 交付完整性未确认"],
    [{ narrative_repaired: true }, "正文已恢复"],
    [{ partial_analysis: true, result_completeness: "complete" }, "部分交付"],
    [{ partial_analysis: false, result_completeness: "partial" }, "部分交付"],
    [{ query_execution: { status: "partial" } }, "查询部分完成 · 交付完整性未确认"],
    [{ query_execution: { status: "failed" } }, "查询失败"],
    [{ query_execution: { status: "not_executed" } }, "未执行查询"],
    [{ result_completeness: "unknown" }, "交付完整性未确认"],
    [{ result_completeness: "empty", narrative_repaired: true }, "缺数说明"],
    [{ partial_analysis: true, narrative_repaired: true }, "部分交付"],
    [{ value_presentations: { amount: { unit: "亿元" } } }, "交付完整性未确认"],
  ] as const)("按正式交付状态记录报告，保留旧回执兼容 %j", (fields, expected) => {
    const details = { ...report, ...fields };
    const label = trace(details)?.delivery;
    expect(label).toContain(expected);
    expect(label).toContain("解读核对状态未记录");
    expect(label).not.toContain("已核验");
    expect(label?.includes("正文已恢复")).toBe(
      "narrative_repaired" in fields &&
        !("result_completeness" in fields && fields.result_completeness === "empty"),
    );
    expect(trace(details, true)?.delivery).toBeUndefined();
  });
  it.each([
    ["model_checked", "模型已核对解读与数值的对应关系"],
    ["conflict", "解读与数值存在冲突"],
    ["pending", "解读待模型核对"],
    ["unconfirmed", "解读与数值的对应关系未确认"],
    ["业务通过", "解读核对状态未记录"],
  ])("解读核对 %s 与查询、交付和人工复核独立", (verification, interpretation) => {
    const evidence = {
      ...report,
      query_execution: { status: "completed" },
      result_completeness: verification === "model_checked" ? "complete" : "partial",
      interpretation_verification: verification,
    };
    const receipt = { protocol_version: 2, state: { evidence } };
    const delivery = verification === "model_checked" ? "完整交付" : "部分交付";
    expect(trace(receipt)?.report_labels).toEqual({ query: "查询完成", delivery, interpretation });
    expect(trace(receipt)?.delivery).toBe(["查询完成", delivery, interpretation].join(" · "));
    expect(trace({ ...receipt, history_redacted: true })).toBeUndefined();
    expect(trace({ ...evidence, kind: "analysis_report_preview" })?.report_labels).toBeUndefined();
  });
  it("只把同一父链签发的回读记为继承，本轮声明优先于回读", () => {
    const snapshot = {
      ...target,
      topic: "存款",
      organizations: { codes: ["A"], names: ["甲行"] },
    };
    const read = {
      role: "tool" as const,
      entry_id: "m",
      tool_call_id: "t",
      timestamp: 1,
      tool: "analysis_read",
      is_error: false,
      details: {
        ...result,
        inquiry_target_snapshot: { ...snapshot, operationId: "old", ref: "target:old" },
      },
    };
    const reuse = {
      ...read,
      details: { ...read.details, inquiry_reuse_target_ref: "target:previous" },
    };
    const query = {
      ...read,
      tool: "metric_query",
      details: { ...result, inquiry_target_snapshot: { ...snapshot, parentRef: "target:actual" } },
    };
    const standalone = queryLogTrace([read], "op");
    expect(standalone?.conditions.join()).toContain("run:one");
    expect(standalone?.parent).toBeUndefined();
    expect(queryLogTrace([reuse, read], "op")?.parent).toBe("target:previous");
    expect(queryLogTrace([reuse, query], "op")?.parent).toBe("target:actual");
    expect(queryLogTrace([query, reuse], "op")?.parent).toBe("target:actual");
  });
  it.each([
    [{ time: { trend_months: 6 } }, "6 个月"],
    [{ time: { trend_months: "current_year" } }, "年初至今"],
    [{ time: { trend_months: "latest_year" } }, "最新有值日所在年"],
    [{ trend_window: "year_to_date" }, "最新有值日所在年"],
  ] as const)("按当前或历史协议展示已授权的趋势范围 %j", (window, label) => {
    const snapshot = {
      ...target,
      topic: "存款",
      organizations: { codes: ["A"], names: ["甲行"] },
      ...window,
      time: { date_selection: "latest_snapshot", anchor_date: "2026-09-30", ...("time" in window ? window.time : {}) },
    };
    expect(trace({ ...result, inquiry_target_snapshot: snapshot })?.goal).toContain(label);
    expect(trace({ ...result, inquiry_target_snapshot: { ...snapshot, organizations: target.organizations } })?.goal).toBeFalsy();
  });
  it("按回执版本区分未绑定指标和未完成查询", () => {
    const plan = { topic_name: "存款", pending_metric_codes: ["M"] };
    expect(trace({ ...result, topic_execution: plan })?.plans).toEqual(["存款 · 未绑定 M"]);
    expect(trace({ ...result, topic_execution: { ...plan, unbound_metric_codes: [] } })?.plans)
      .toEqual(["存款 · 尚未完成 M"]);
  });
  it("只查甲且乙没有成功回执时，不能从声明或失败回执带出乙", () => {
    const one = trace({ ...result, inquiry_target_snapshot: target });
    expect(JSON.stringify(one)).toContain("甲行");
    expect(JSON.stringify(one)).not.toContain("乙行");
    expect(JSON.stringify(trace(failed, true))).not.toContain("乙行");
    expect(
      trace({
        ...result,
        inquiry_target_snapshot: {
          ...target,
          topic: "存款",
          organizations: { codes: ["A"], names: ["甲行"] },
        },
      })?.goal,
    ).toContain("甲行");
  });
  it("各批查询分开保留成功范围、基期和错误，失权子项使本轮投影不可用", () => {
    const bundle = {
      kind: "semantic_results",
      status: "partial",
      inquiry_target_snapshot: target,
      results: [result, failed],
    };
    const view = trace(bundle);
    expect(view?.conditions).toHaveLength(1);
    expect(view?.bases).toEqual(["2026-08-31"]);
    expect(view?.checks.join()).toContain("QUERY_FAILED");
    expect(JSON.stringify(view)).not.toContain("乙行");
    expect(trace({ ...bundle, results: [result, { history_redacted: true }] })).toBeUndefined();
  });
});
