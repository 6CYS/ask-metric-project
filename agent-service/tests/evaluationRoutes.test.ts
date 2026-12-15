import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BackendUser } from "../src/backendClient.js";
import { loadConfig } from "../src/config.js";
import { auditOwner } from "../src/auditOwnership.js";
import type { LogSession } from "../src/queryLogs.js";
import type { ProjectedMessage } from "../src/sessionProjection.js";
import { createEvaluationRoutes } from "../src/evaluation/routes.js";
import { EvaluationService } from "../src/evaluation/service.js";
import { EvaluationStore } from "../src/evaluation/store.js";
import type {
  EvaluationDataset,
  EvaluationRun,
  SessionEvaluationClient,
} from "../src/evaluation/types.js";

const actor: BackendUser = {
  id: "owner",
  username: "owner",
  display_name: "测试",
  org_code: "100",
  org_name: "机构",
  role_code: "user",
};
const data = {
  name: "隔离题集",
  description: "",
  groups: [{ id: "g1", name: "组", turns: [{ id: "q1", question: "问题", expected: "" }] }],
};

const scorecard = {
  scores: {
    data: 30,
    definition: 20,
    coverage: 15,
    analysis: "na",
    clarity: 10,
    chart: "na",
    performance: 5,
  },
  quality: {
    compared: "na",
    explained: "na",
    mechanical: "no",
    unsupported: "no",
    repeated: "no",
    residual: "na",
    chartProvided: "na",
    chartPlacement: "na",
    chartScope: "na",
    noRequery: "yes",
    receipt: "yes",
    revision: "na",
    page: "yes",
  },
  vetoes: [],
};

describe("evaluation routes", () => {
  let root: string;
  let app: Hono<{ Variables: { user: BackendUser; token: string } }>;
  let service: EvaluationService;
  let reportMessages: ProjectedMessage[];
  let authorizedLog: LogSession | undefined;
  beforeEach(() => {
    reportMessages = [];
    authorizedLog = undefined;
    root = mkdtempSync(join(tmpdir(), "evaluation-routes-"));
    const config = loadConfig({
      AGENT_MODEL_API_KEY: "isolated",
      AGENT_MODEL_BASE_URL: "https://unused.invalid",
      AGENT_MODEL_NAME: "isolated",
      AGENT_DATA_DIR: root,
    });
    const client: SessionEvaluationClient = {
      createSession: () => Promise.resolve("session"),
      executeTurn: () =>
        Promise.resolve({
          status: "completed",
          run_status: "succeeded",
          user_entry_id: "entry",
          operation_id: "operation",
          answer_status: "answered",
          error_code: null,
          error_message: null,
          timings_ms: {},
        }),
      readTurn: () => Promise.resolve(reportMessages),
      cancelTurn: () => Promise.resolve(),
      deleteSession: () => Promise.resolve(),
    };
    service = new EvaluationService(new EvaluationStore(root), client, config);
    app = new Hono();
    app.use("*", async (context, next) => {
      context.set("user", { ...actor, id: context.req.header("X-Owner") ?? actor.id });
      if (context.req.header("X-Role") === "admin")
        context.set("user", {
          ...actor,
          role_code: "SYSTEM_ADMIN",
          can_query_all_organizations: true,
        });
      context.set("token", "current-token");
      await next();
    });
    app.route(
      "/evaluations",
      createEvaluationRoutes(service, () => Promise.resolve(authorizedLog)),
    );
  });
  afterEach(async () => {
    await service.waitForIdle();
    rmSync(root, { recursive: true, force: true });
  });
  const json = (body: unknown, method = "POST") => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("supports create, versioned edit, frozen run and manual review", async () => {
    const created = await app.request("/evaluations/datasets", json(data));
    expect(created.status).toBe(201);
    const dataset = (await created.json()) as EvaluationDataset;
    expect(await (await app.request("/evaluations/datasets")).json()).toMatchObject({
      items: [{ id: dataset.id }],
    });
    expect(
      (
        await app.request(
          `/evaluations/datasets/${dataset.id}`,
          json({ ...data, version: 1 }, "PUT"),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          `/evaluations/datasets/${dataset.id}`,
          json({ ...data, version: 1 }, "PUT"),
        )
      ).status,
    ).toBe(409);
    const started = await app.request(
      "/evaluations/runs",
      json({
        dataset_id: dataset.id,
        dataset_version: 2,
        name: "批次",
        version_label: "v1",
        data_label: "隔离样本",
      }),
    );
    expect(started.status).toBe(201);
    const run = (await started.json()) as EvaluationRun;
    await service.waitForIdle();
    expect(await (await app.request(`/evaluations/runs/${run.id}`)).json()).toMatchObject({
      status: "completed",
      turns: [{ review: null }],
    });
    expect(
      (
        await app.request(
          `/evaluations/runs/${run.id}/turns/q1/review`,
          json({ verdict: "passed", note: "已核对", scorecard }, "PUT"),
        )
      ).status,
    ).toBe(200);
    expect(await (await app.request(`/evaluations/runs/${run.id}/turns/q1`)).json()).toMatchObject({
      turn: { review: { verdict: "passed" } },
      messages: [],
    });
    expect(await (await app.request("/evaluations/runs")).json()).toMatchObject({
      items: [{ id: run.id }],
    });
    expect(
      (await app.request(`/evaluations/runs/${run.id}`, { headers: { "X-Owner": "other" } }))
        .status,
    ).toBe(404);
  });

  it("rejects malformed input and invalid review verdicts with controlled errors", async () => {
    expect((await app.request("/evaluations/datasets", json({ ...data, groups: [] }))).status).toBe(
      400,
    );
    expect(
      (
        await app.request("/evaluations/datasets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{",
        })
      ).status,
    ).toBe(400);
    const dataset = await service.createDataset(actor.id, data);
    const run = await service.startRun(actor, "token", {
      dataset_id: dataset.id,
      dataset_version: 1,
      name: "批次",
      version_label: "",
      data_label: "",
    });
    await service.waitForIdle();
    expect(
      (
        await app.request(
          `/evaluations/runs/${run.id}/turns/q1/review`,
          json({ verdict: "automatic_pass", note: "" }, "PUT"),
        )
      ).status,
    ).toBe(400);
    expect((await app.request(`/evaluations/runs/${run.id}/cancel`, json({}))).status).toBe(409);
  });

  it("选题按冻结批次、原顺序和必要前文重跑，隔离账号与已改动的题库", async () => {
    const turns = ["首轮", "追问", "后续"].map((question, i) => ({
      id: "q" + i,
      question,
      expected: "期望" + i,
    }));
    const d = await service.createDataset(actor.id, {
      ...data,
      groups: [{ id: "g", name: "分析｜高难｜比较", turns }],
    });
    const input = {
      dataset_id: d.id,
      dataset_version: d.version,
      name: "定向复测",
      version_label: "v2",
      data_label: "隔离",
    };
    const path = "/evaluations/runs/selection";
    for (const turn_ids of [[], ["other"]])
      expect((await app.request(path, json({ ...input, turn_ids }))).status).toBe(400);
    const original = await service.startRun(actor, "current-token", input);
    await service.waitForIdle();
    await service.updateDataset(actor.id, d.id, d.version, data);
    const selection = {
      ...input,
      source_run_id: original.id,
      turn_ids: ["q1", "q1"],
      pricing: { input: 2, output: 4, source: "人工登记" },
    };
    expect((await app.request(path, json({ ...selection, source_run_id: undefined }))).status).toBe(
      409,
    );
    expect(
      (
        await app.request(
          path,
          json({ ...selection, pricing: { ...selection.pricing, input: -1 } }),
        )
      ).status,
    ).toBe(400);
    expect((await app.request(path, json({ ...selection, dataset_version: 2 }))).status).toBe(409);
    const post = json(selection);
    expect(
      (await app.request(path, { ...post, headers: { ...post.headers, "X-Owner": "another" } }))
        .status,
    ).toBe(404);
    const response = await app.request(path, post);
    expect(response.status).toBe(201);
    const run = (await response.json()) as EvaluationRun;
    await service.waitForIdle();
    expect(await service.getRun(actor.id, run.id)).toMatchObject({
      pricing: selection.pricing,
      source_run_id: original.id,
      dataset: { groups: [{ id: "g", turns: turns.slice(0, 2) }] },
      turns: [{ id: "q0" }, { id: "q1" }],
    });
    expect((await service.getRun(actor.id, original.id)).turns).toHaveLength(3);
  });

  function requestRun(dataset: EvaluationDataset, turn_ids?: string[], source_run_id?: string) {
    return app.request(
      turn_ids ? "/evaluations/runs/selection" : "/evaluations/runs",
      json({
        name: "定向验证",
        version_label: "",
        data_label: "",
        dataset_id: dataset.id,
        dataset_version: dataset.version,
        execution_mode: "online",
        turn_ids,
        source_run_id,
      }),
    );
  }

  it.each([
    ["已剔除题面演练", 201],
    ["仅用于离线", 400],
    ["用途：仅用于离线", 400],
    ["仅用于离线分析后可上线", 201],
    ["历史说明。仅供隔离演练，禁止作为实际业务数据。", 400],
  ] as const)("无用途字段的旧问题集按声明兼容 %s", async (description, status) => {
    const dataset = await service.createDataset(actor.id, { ...data, description });
    expect((await requestRun(dataset)).status).toBe(status);
  });

  it("发起参数不能覆盖已保存用途，冻结的重测保留原组与前文", async () => {
    const input = {
      ...data,
      execution_mode: "online",
      description: "仅用于离线",
      groups: [
        {
          id: "real",
          name: "仅供隔离演练",
          execution_mode: "online",
          turns: [
            { id: "first", question: "第一问", expected: "" },
            { id: "next", question: "再问", expected: "" },
          ],
        },
        {
          id: "practice",
          name: "单轮",
          execution_mode: "offline",
          turns: [{ id: "extra", question: "演练", expected: "" }],
        },
      ],
    };
    const dataset = await service.createDataset(actor.id, input);
    for (const ids of [undefined, ["extra"], ["next", "extra"]])
      expect((await requestRun(dataset, ids)).status).toBe(400);
    const response = await requestRun(dataset, ["next"]);
    expect(response.status).toBe(201);
    const run = (await response.json()) as EvaluationRun;
    expect(run.dataset.groups).toEqual([input.groups[0]]);
    await service.waitForIdle();
    const edited = await service.updateDataset(actor.id, dataset.id, 1, {
      ...input,
      name: "改名",
      description: "",
      execution_mode: "offline",
    });
    expect((await requestRun(edited, ["first"])).status).toBe(400);
    expect((await service.getRun(actor.id, run.id)).dataset).toEqual(run.dataset);
    expect((await requestRun(dataset, ["next"], run.id)).status).toBe(201);
  });

  it("混合题集禁止按整包或选中离线组发起，也不影响单独的真实组", async () => {
    const d = await service.createDataset(actor.id, {
      ...data,
      groups: [
        ...data.groups,
        {
          id: "offline",
          name: "仅供隔离演练",
          turns: [{ id: "q2", question: "隔离", expected: "" }],
        },
      ],
    });
    const input = {
      dataset_id: d.id,
      dataset_version: 1,
      name: "定向",
      version_label: "",
      data_label: "",
    };
    for (const turn_ids of [undefined, ["q2"]])
      expect((await app.request("/evaluations/runs", json({ ...input, turn_ids }))).status).toBe(
        400,
      );
    expect(
      (await app.request("/evaluations/runs/selection", json({ ...input, turn_ids: ["q1"] })))
        .status,
    ).toBe(201);
  });

  it("未评、无业务核验、适用核心零分和否决不能通过，允许保留待复核和不适用项", async () => {
    const d = await service.createDataset(actor.id, data);
    const run = await service.startRun(actor, "current-token", {
      dataset_id: d.id,
      dataset_version: 1,
      name: "评分",
      version_label: "",
      data_label: "",
    });
    await service.waitForIdle();
    const path = "/evaluations/runs/" + run.id + "/turns/q1/scorecard";
    const submit = (card: unknown, verdict = "passed") =>
      app.request(path, json({ verdict, scorecard: card, note: "说明" }, "PUT"));
    const partial = { ...scorecard, scores: { ...scorecard.scores, data: null } };
    const veto = { ...scorecard, vetoes: ["permission"] };
    for (const card of [
      undefined,
      partial,
      veto,
      ...[0, "na"].map((v) => ({
        ...scorecard,
        scores: { ...scorecard.scores, data: v, definition: v, coverage: v, performance: 1 },
      })),
      { ...scorecard, scores: { ...scorecard.scores, data: 0 } },
      { ...scorecard, scores: { ...scorecard.scores, data: 31 } },
      ...[
        { receipt: "na" },
        { explained: null },
        { mechanical: "yes" },
        { repeated: "yes" },
        { residual: "no" },
        { unsupported: "yes" },
        { chartScope: "no" },
      ].map((patch) => ({ ...scorecard, quality: { ...scorecard.quality, ...patch } })),
    ])
      expect((await submit(card)).status).toBe(400);
    expect((await submit(partial, "needs_review")).status).toBe(200);
    expect((await submit(scorecard)).status).toBe(200);
    expect((await submit(veto, "failed")).status).toBe(200);
    expect((await service.getRun(actor.id, run.id)).turns[0]?.review).toMatchObject({
      verdict: "failed",
      scorecard: veto,
    });
  });

  it("测评报告仅同一账号、同请求和操作的管理员可以核对脱敏改写", async () => {
    const d = await service.createDataset(actor.id, data);
    const run = await service.startRun(actor, "current-token", {
      dataset_id: d.id,
      dataset_version: 1,
      name: "评分",
      version_label: "",
      data_label: "",
    });
    await service.waitForIdle();
    const turn = (await service.getRun(actor.id, run.id)).turns[0]!;
    const notes = [
      { before: "同比〔数值〕", after: "同比〔引用〕", reason: "按正式比较口径核对方向和幅度" },
    ];
    reportMessages = [
      {
        role: "tool",
        entry_id: "tool",
        timestamp: 2,
        tool: "analysis_report_present",
        tool_call_id: "call",
        is_error: false,
        details: {
          kind: "business_report",
          status: "succeeded",
          public_answer: "回答",
          report: { summary: "回答" },
          query_execution: { status: "completed" },
          result_completeness: "partial",
          interpretation_verification: "model_checked",
        },
      },
    ];
    authorizedLog = {
      owner: auditOwner({ owner_user_id: actor.id }),
      session_id: "session",
      title: "标题",
      legacy: false,
      created_at: 0,
      last_active_at: 2,
      rounds: [
        {
          id: "entry",
          number: 1,
          question: "问题",
          answers: ["回答"],
          started_at: 1,
          ended_at: 2,
          duration_ms: 1,
          status: "success",
          retry_count: 0,
          operation_id: "operation",
          request_id: turn.request_id,
          model: null,
          error_code: null,
          task_ids: [],
          steps: [],
          query_started: true,
          access_restricted: false,
          context: { organizations: [], metrics: [], dates: [] },
          trace: {
            goal: undefined,
            parent: undefined,
            delivery: "查询完成 · 部分交付 · 模型已核对解读与数值的对应关系",
            conditions: [],
            bases: [],
            plans: [],
            sources: [],
            checks: [],
            first_visible_ms: 1,
            model_first_token_ms: [],
            revision_notes: notes,
          },
        },
      ],
    };
    const path = "/evaluations/runs/" + run.id + "/turns/q1";
    const get = async (role: string) =>
      (await (await app.request(path, { headers: { "X-Role": role } })).json()) as Record<
        string,
        unknown
      >;
    const detail = await get("user");
    expect(detail.revision_notes).toBeUndefined();
    expect(detail.report_labels).toEqual({
      query: "查询完成",
      delivery: "部分交付",
      interpretation: "模型已核对解读与数值的对应关系",
    });
    expect(detail.turn).toMatchObject({ status: "completed", review: null });
    expect(JSON.stringify(await service.getRun(actor.id, run.id))).not.toContain("report_labels");
    expect((await get("admin")).revision_notes).toEqual(notes);
    const round = authorizedLog.rounds[0]!;
    round.request_id = "unrelated";
    expect((await get("admin")).revision_notes).toBeUndefined();
    round.request_id = turn.request_id;
    round.access_restricted = true;
    expect((await get("admin")).revision_notes).toBeUndefined();
    expect(JSON.stringify(await service.getRun(actor.id, run.id))).not.toContain("revision_notes");
  });
});
