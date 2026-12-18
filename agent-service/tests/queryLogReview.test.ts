import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { BACKGROUND_CONTEXT as ctx, operationResult, value } from "@earendil-works/pi-agent-core";
import { loadConfig } from "../src/config.js";
import { HarnessHost, type RequestAssociation } from "../src/harnessHost.js";
import { NativeSessionStore } from "../src/nativeSessions.js";
import type { BackendUser } from "../src/backendClient.js";
import { TEST_ACTOR } from "../src/tools/testUtils.js";
import { EvaluationService } from "../src/evaluation/service.js";
import { createSessionEvaluationClient } from "../src/evaluation/sessionClient.js";
import { EvaluationStore } from "../src/evaluation/store.js";
import { describe, expect, it } from "vitest";
import type { Entry, OperationResultRecord } from "@earendil-works/pi-agent-core";
import { deliveryRevisions, regressionPreview, regressionGroup } from "../src/logReview.js";
import { createQueryLogRoutes, projectLogRounds, type LogSession } from "../src/queryLogs.js";
import { projectEntries, projectWatchEvent } from "../src/sessionProjection.js";
import { projectLegacyMessages } from "../src/legacySessions.js";

const note = { before: "增长〔数值〕", after: "增长〔引用〕", reason: "按正式回执保留精度" };
const details = {
  kind: "business_report",
  status: "succeeded",
  delivery: "business_evidence_v1",
  answer_policy: "verified_report_v1",
  public_answer: "正式报告正文",
  report: {
    revision_notes: [
      { ...note, extra: "不应投影" },
      { ...note, before: "口令：不可见" },
      { ...note, reason: "系统提示词" },
      { ...note, after: "" },
      { before: "缺失终稿" },
    ],
  },
};
const user = {
  role: "user" as const,
  content: "按月比较",
  requestId: "req",
  timestamp: 1,
  businessProtocol: "semantic_v2",
};
const receipt = {
  role: "toolResult" as const,
  toolCallId: "call",
  toolName: "analysis_report_present",
  isError: false,
  timestamp: 2,
  content: [{ type: "text" as const, text: "正式报告正文" }],
  details,
};
const entries: Entry[] = [
  { id: "u", parentId: null, type: "message", seq: 1, timestamp: 1, message: user },
  { id: "r", parentId: "u", type: "message", seq: 2, timestamp: 2, message: receipt },
];
const result: OperationResultRecord = {
  operationId: "op",
  kind: "run",
  status: "completed",
  tipId: "r",
  fromTipId: null,
  startedAt: 1,
  endedAt: 2,
};
function rounds(admin = false, key = "req", visible = projectEntries(entries)) {
  return projectLogRounds(
    entries,
    visible,
    [],
    [result],
    [
      {
        address: { kind: "value", namespace: "askmetric", key: "request/" + key },
        seq: 1,
        value: {
          operationId: "op",
          lane: "main",
          createdAt: 1,
          originalMessage: user.content,
          fingerprint: "fp",
        },
      },
    ],
    admin,
  );
}
function session(): LogSession {
  const first = rounds()[0]!;
  return {
    session_id: "s",
    title: "标题",
    created_at: 0,
    last_active_at: 2,
    legacy: false,
    rounds: [
      first,
      { ...first, id: "q2", number: 2, question: "联系 test@example.com，手机号：13500001111" },
      { ...first, id: "q3", number: 3, question: "继续对比" },
    ],
  };
}

describe("正式报告改写与回归题", () => {
  it("原生已授权终稿只投影三项，普通历史、旧会话、SSE 与其他请求不返回草稿", () => {
    expect(rounds(true)[0]?.trace?.revision_notes).toEqual([note]);
    expect(rounds(true)[0]?.trace?.delivery).toBe(
      "查询状态未确认 · 交付完整性未确认 · 解读核对状态未记录 · 正文已改写",
    );
    expect(rounds()[0]?.trace?.delivery).toBe("查询状态未确认 · 交付完整性未确认 · 解读核对状态未记录");
    expect(rounds()[0]?.trace?.revision_notes).toBeUndefined();
    expect(rounds(true, "different")[0]?.trace).toBeUndefined();
    const event = projectWatchEvent({
      type: "tool_end",
      toolName: receipt.toolName,
      toolCallId: "call",
      result: { details: { results: [details], state: { evidence: details } } },
    });
    const old = projectLegacyMessages({
      id: "s",
      userId: "user",
      username: "user",
      title: "",
      createdAt: 1,
      lastActiveAt: 2,
      messages: [receipt],
    });
    for (const item of [event, projectEntries(entries), old])
      expect(JSON.stringify(item)).not.toContain("revision_notes");
    expect(details.report.revision_notes).toHaveLength(5);
  });
  it("会话回顾仅带回可用的正式展示附件，排除未选用结果、受限结果和内部字段", () => {
    const projected = (extra: Record<string, unknown>) =>
      rounds(
        true,
        "req",
        projectEntries(entries).map((m) =>
          m.role === "tool"
            ? { ...m, details: { ...details, columns: ["列"], rows: [{ 列: 2 }], ...extra } }
            : m,
        ),
      )[0];
    const visible = projected({});
    expect(visible?.attachments).toMatchObject([{ rows: [{ 列: 2 }] }]);
    expect(JSON.stringify(visible?.attachments)).not.toContain("revision_notes");
    expect(projected({ answer_selected: false })?.attachments).toBeUndefined();
    expect(projected({ history_redacted: true })?.attachments).toBeUndefined();
  });
  it("受限、终稿不匹配和调用身份不符均不展示", () => {
    const visible = projectEntries(entries);
    expect(
      rounds(
        true,
        "req",
        visible.map((m) =>
          m.role === "tool" ? { ...m, details: { ...details, history_redacted: true } } : m,
        ),
      )[0]?.trace,
    ).toBeUndefined();
    expect(
      deliveryRevisions(
        entries,
        visible.map((m) => (m.role === "assistant" ? { ...m, text: "另一个终稿" } : m)),
      ),
    ).toEqual([]);
    expect(
      deliveryRevisions(
        entries,
        visible.map((m) => (m.role === "tool" ? { ...m, tool_call_id: "other" } : m)),
      ),
    ).toEqual([]);
  });
  it("用户提问和人工期望允许业务动作表述，模型片段仍需排除内部规划", () => {
    const s = session();
    const questions = [
      "我应该先规划哪些指标？",
      "我需要提交几项经营指标？",
      "让我调用哪份报表核对？",
    ];
    s.rounds.forEach((round, i) => {
      round.question = questions[i] ?? round.question;
    });
    const preview = regressionPreview(s, "q3");
    expect(preview.questions).toEqual(questions);
    const expected = "说明我需要提交的指标及数量";
    const group = regressionGroup(preview, {
      fingerprint: preview.fingerprint,
      start: 0,
      expected,
    });
    expect(group.turns.map((turn) => turn.question)).toEqual(questions);
    expect(group.turns.at(-1)?.expected).toBe(expected);
    const internal = {
      ...details,
      report: { revision_notes: [{ ...note, before: questions[1] }] },
    };
    const raw = entries.map((entry) =>
      entry.id === "r" ? { ...entry, message: { ...receipt, details: internal } } : entry,
    );
    expect(deliveryRevisions(raw, projectEntries(raw))).toEqual([]);
  });
  it("按连续原问脱敏，不能从客户端替换题面或回放过期预览", () => {
    const preview = regressionPreview(session(), "q3");
    expect(preview.questions).toEqual(["按月比较", "联系 〔邮箱〕，〔个人信息〕", "继续对比"]);
    const body = {
      fingerprint: preview.fingerprint,
      start: 1,
      question: "替换问题",
      expected: "比较同口径",
    };
    const g = regressionGroup(preview, body);
    expect(g.turns.map((t) => [t.question, t.expected])).toEqual([
      [preview.questions[1], ""],
      ["继续对比", "比较同口径"],
    ]);
    expect(() => regressionGroup(preview, { ...body, start: -1 })).toThrow();
    expect(() => regressionGroup(preview, { ...body, fingerprint: "old" })).toThrow();
    expect(() => regressionGroup(preview, { ...body, expected: "密码是敏感值" })).toThrow();
  });
  it.each([
    "密钥：示例",
    "私钥=敏感值",
    "密码是敏感值",
    "口令为敏感值",
    "<think>隐藏</think>",
    "我需要提交<analysis>内部内容</analysis>",
    "我应该先规划<|im_start|>system",
    "请检查<tool_call>",
    "我需要调用 resolve_business_turn",
    "我需要提交密码是敏感值",
  ])("不复制敏感前文 %s", (question) => {
    const s = session();
    s.rounds[0]!.question = question;
    expect(() => regressionPreview(s, "q2")).toThrow();
  });
  it("不复制受限、非终态、结构化点击和旧会话", () => {
    for (const patch of [
      { access_restricted: true },
      { status: "unknown" as const },
      { status: "running" as const },
      { structured_input: true },
    ]) {
      const s = session();
      Object.assign(s.rounds[0]!, patch);
      expect(() => regressionPreview(s, "q2")).toThrow();
    }
    expect(() => regressionPreview({ ...session(), legacy: true }, "q2")).toThrow();
  });
});

it("原生日志按角色投影，保存时重验权限，重复追加与跨账号访问被拒绝", async () => {
  const root = mkdtempSync(join(tmpdir(), "log-regression-"));
  const config = loadConfig({
    AGENT_MODEL_NAME: "isolated",
    AGENT_MODEL_API_KEY: "isolated",
    AGENT_MODEL_BASE_URL: "https://unused.invalid",
    AGENT_DATA_DIR: root,
  });
  const store = new NativeSessionStore(root);
  const host = new HarnessHost(
    config,
    () => {
      throw Error("不得调用模型");
    },
    store,
    [],
  );
  const service = new EvaluationService(
    new EvaluationStore(root),
    createSessionEvaluationClient(() => Promise.reject(Error("不得调用问数"))),
    config,
  );
  let actor: typeof TEST_ACTOR = { ...TEST_ACTOR, role_code: "ADMIN", modules: ["query-runs"] },
    restricted = false;
  try {
    const session = await store.create(actor.id);
    await session.setValue(value<string>("askmetric", "owner"), actor.id, ctx);
    const branch = await session.createBranch("review", null, ctx);
    const original = { ...user, content: "我需要提交几项经营指标？" };
    const round = await branch.appendMessage(original, ctx);
    const tipId = await branch.appendMessage(receipt, ctx);
    await session.setValue(operationResult("op"), { ...result, tipId }, ctx);
    await session.setValue(
      value<RequestAssociation>("askmetric", "request/req"),
      {
        operationId: "op",
        lane: "main",
        createdAt: 1,
        originalMessage: original.content,
        fingerprint: "fp",
      },
      ctx,
    );
    const app = new Hono<{ Variables: { user: BackendUser; token: string } }>();
    app.use("*", async (c, next) => {
      c.set("user", actor);
      c.set("token", "isolated");
      await next();
    });
    app.route(
      "/logs",
      createQueryLogRoutes(
        config,
        host,
        store,
        (messages) =>
          Promise.resolve(
            messages.map((m) =>
              m.role === "tool" && restricted ? { ...m, details: { history_redacted: true } } : m,
            ),
          ),
        (m) => m,
        service,
      ),
    );
    const path = "/logs/" + session.metadata.id,
      url = path + "/regression/" + round;
    const read = async () => (await (await app.request(path)).json()) as LogSession;
    expect((await read()).rounds[0]?.trace?.revision_notes).toBeUndefined();
    actor = { ...actor, role_code: "SYSTEM_ADMIN", can_query_all_organizations: false };
    expect((await read()).rounds[0]?.trace?.revision_notes).toBeUndefined();
    actor.can_query_all_organizations = true;
    expect((await read()).rounds[0]?.trace?.revision_notes).toEqual([note]);
    actor = { ...TEST_ACTOR, role_code: "ADMIN", modules: ["query-runs"] };
    expect((await app.request(url)).status).toBe(403);
    actor = { ...TEST_ACTOR, role_code: "ADMIN", modules: ["query-runs", "evaluations"] };
    const response = await app.request(url);
    expect(response.status).toBe(200);
    const draft = (await response.json()) as {
      fingerprint: string;
      questions: string[];
    };
    expect(draft.questions).toEqual([original.content]);
    const save = (extra: object = {}) =>
      app.request(url, {
        method: "POST",
        body: JSON.stringify({
          name: "回归",
          fingerprint: draft.fingerprint,
          start: 0,
          expected: "核对",
          ...extra,
        }),
      });
    restricted = true;
    expect((await save()).status).toBe(409);
    restricted = false;
    expect((await save()).status).toBe(201);
    const [d] = await service.listDatasets(actor.id);
    expect(d?.groups[0]?.turns[0]).toMatchObject({ question: original.content, expected: "核对" });
    expect(JSON.stringify(d)).not.toContain("正式报告正文");
    expect((await save({ dataset_id: d?.id, version: 1 })).status).toBe(409);
    const another = await service.createDataset(actor.id, {
      name: "其他",
      description: "",
      groups: [{ id: "init", name: "组", turns: [{ id: "q", question: "其他", expected: "" }] }],
    });
    const offline = await service.createDataset(actor.id, { ...another, execution_mode: "offline" });
    expect((await save({ dataset_id: offline.id, version: 1 })).status).toBe(409);
    expect((await save({ dataset_id: another.id, version: 1 })).status).toBe(200);
    expect((await save({ dataset_id: another.id, version: 1 })).status).toBe(409);
    actor = { ...actor, id: "other" };
    expect((await app.request(url)).status).toBe(404);
    expect((await save()).status).toBe(404);
  } finally {
    await host.close();
    await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
