import { expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { storedQuestions } from "../src/historyQuestions.js";
import { businessEvent, businessSnapshot } from "../src/businessView.js";

it("历史、实时及重连显示同源结果和 SQL 身份，移除模型工具轨迹和内部回执", () => {
  const result = { kind: "metric_read", status: "succeeded", task_id: "task", result_id: "r",
    run_id: 21, rows: [{ value: 8 }], public_answer: "余额为8", debug: "hidden" };
  const details = { kind: "semantic_results", results: [result], semantic_task: {
    state: { evidence: "hidden" }, pending_questions: [{ question_id: "q" }] } };
  const snapshot = {
    executions: ["hidden"], model_wait: "hidden", messages: [
      { role: "user", text: "余额" },
      { role: "assistant", text: "", tools: ["hidden"] },
      { role: "tool", tool: "hidden", details },
    ],
  };
  const restored = businessSnapshot(snapshot);
  for (const output of [restored, businessEvent("accepted", { snapshot }),
    businessEvent("snapshot", snapshot), businessEvent("tool_end", { tool: "hidden", details })]) {
    const json = JSON.stringify(output);
    expect(json).not.toContain("hidden");
    expect(json).toContain("余额为8");
    expect(json).toContain('"run_id":21');
    expect(json).toContain('"result_id":"r"');
    expect(json).toContain('"question_id":"q"');
    expect(json).toContain('"rows":[{"value":8}]');
  }
  expect(result.debug).toBe("hidden");
  expect(businessEvent("execution", { execution: "hidden" })).toEqual({ event: "progress", data: {} });
  expect(businessEvent("run_terminal", { run_status: "failed", timings_ms: {} }).data).toEqual({ run_status: "failed" });
});

it("业务用户的实时和历史回执保留本轮汇总偏好", () => {
  const details = { kind: "analysis_evidence", status: "succeeded", inquiry_summary_only: true };
  expect(businessEvent("tool_end", { tool: "metric_query", details }).data).toMatchObject({ details });
  expect(businessSnapshot({ messages: [{ role: "tool", details }] }).messages).toMatchObject([{ details }]);
});

it.each(["inquiry_query_error", "inquiry_query_reuse", "business_report", "analysis_evidence"])(
  "仅汇总的 %s 业务视图保留偏好，不投影机构明细与缺报名单", (kind) => {
    const details = { kind, inquiry_summary_only: true, org_names: ["甲行"], gaps: ["甲行缺报"],
      rows: [{ org_name: "甲行" }], evidence_items: [{ org_name: "甲行" }], report: {
        summary: "已汇总", presentation: { scope: "1家机构", source_notices: ["甲行"], limitations: ["甲行"] },
      } };
    const live = businessEvent("tool_end", { tool: "metric_query", details }).data;
    const history = businessSnapshot({ messages: [{ role: "tool", details }] });
    expect(live).toMatchObject({ details: { inquiry_summary_only: true } });
    expect(history.messages).toMatchObject([{ details: { inquiry_summary_only: true } }]);
    expect(JSON.stringify([live, history])).not.toContain("甲行");
    expect(details.gaps).toEqual(["甲行缺报"]);
  },
);

it("报表、旧版 SQL 证据和计算失败在业务投影后仍能回放", () => {
  const source = { task_id: "task-1", run_id: 20, result_id: "r1" };
  const report = { kind: "business_report", tasks: [source], report: {
    summary: "余额", plans: [{ questions: ["上月余额"], rationale: "内部" }], charts: [{ type: "bar" }],
  } };
  const wrapped = { protocol_version: 2, state: { evidence: report, context: "内部" } };
  const view = businessSnapshot({ messages: [
    { role: "tool", details: wrapped },
    { role: "tool", details: { ...wrapped, answer_selected: false } },
    { role: "tool", tool: "analysis_calculate", is_error: true },
  ] });
  expect(view.messages).toMatchObject([
    { details: { state: { evidence: { tasks: [source], report: {
      plans: [{ questions: ["上月余额"] }], charts: [{ type: "bar" }],
    } } } } },
    { details: { answer_selected: false } },
    { tool: "calculation", is_error: true },
  ]);
  expect(JSON.stringify(view)).not.toContain("内部");
});

it("共享存储批量读取本人提问，排除其他用户、归属不一致、已删除和测评记录", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE agent_sessions (session_id TEXT, owner_user_id TEXT, created_ms INTEGER, deleted INTEGER);
      CREATE TABLE agent_session_records (session_id TEXT, seq INTEGER, kind TEXT, namespace_name TEXT, address_key TEXT, data_json TEXT);
    `);
    for (const id of ["mine", "other", "deleted", "excluded", "mismatch"]) {
      const owner = id === "other" ? "other" : "me";
      db.prepare("INSERT INTO agent_sessions VALUES (?,?,1,?)").run(id, owner, Number(id === "deleted"));
      db.prepare("INSERT INTO agent_session_records VALUES (?,0,'value','askmetric','owner',?)")
        .run(id, JSON.stringify({op:"set",value:id === "mismatch" ? "other" : owner}));
      for (const [seq, role] of ["user", "assistant", "toolResult", "user"].entries()) {
        db.prepare("INSERT INTO agent_session_records VALUES (?,?,'entry',NULL,NULL,?)")
          .run(id, seq + 1, JSON.stringify({type:"message",message:{role,displayText:"问题"+seq,content:"内部",timestamp:seq+5}}));
      }
    }
    const rows = await storedQuestions({
      query: (sql, params) => Promise.resolve(db.prepare(sql).all(String(params?.[0]))),
      execute: () => Promise.reject(new Error("不允许写入")), now: () => Promise.resolve(1),
    }, "me", new Set(["excluded"]));
    expect(rows).toEqual([
      { session_id: "mine", turn: 0, question: "问题0", asked_at: 5 },
      { session_id: "mine", turn: 1, question: "问题3", asked_at: 8 },
    ]);
  } finally { db.close(); }
});

it("内部检索、技能工具不作为业务附件发送", () => {
  for (const kind of ["business_skill_read", "business_knowledge_search"]) {
    const tool = { role: "tool", tool: kind, details: { kind, items: ["private"], status: "succeeded" } };
    expect(businessSnapshot({ messages: [tool] })).toEqual({ messages: [] });
    expect(businessEvent("tool_end", tool)).toEqual({ event: "progress", data: {} });
  }
});
