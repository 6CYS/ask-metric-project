import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import {
  BACKGROUND_CONTEXT as ctx, operationMeta, operationResult, value,
  type OperationResultRecord,
} from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { BackendApiError, BackendClient } from "../src/backendClient.js";
import { loadConfig } from "../src/config.js";
import { EvaluationService } from "../src/evaluation/service.js";
import { createSessionEvaluationClient } from "../src/evaluation/sessionClient.js";
import { EvaluationStore } from "../src/evaluation/store.js";
import { HarnessHost } from "../src/harnessHost.js";
import { NativeSessionStore } from "../src/nativeSessions.js";
import type { filterLogSessions, LogSession } from "../src/queryLogs.js";
import { createApp } from "../src/routes.js";
import { TEST_ACTOR } from "../src/tools/testUtils.js";
import { DIAGNOSTIC_NAMESPACE } from "../src/inquiryDiagnostics.js";
import { DatabaseSessionStore } from "../src/databaseSessions.js";
import { createDiagnosticRoutes } from "../src/diagnosticRoutes.js";

const answer = "仅授权后可见的分析结论";
let directory: string, store: NativeSessionStore, host: HarnessHost, app: ReturnType<typeof createApp>;
let me: MockInstance<BackendClient["getMe"]>;
let evaluations: EvaluationService;
let task: MockInstance<BackendClient["getTask"]>;
let scope: MockInstance<BackendClient["resolveBusinessField"]>;
const readTask = (id: string) => Promise.resolve({
  task_id: id, conversation_id: "fixture", version: 1, status: "SUCCEEDED" as const,
  result: { result_id: id + "-result" },
});

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "log-list-"));
  const config = loadConfig({
    AGENT_DATA_DIR: directory, AGENT_MODEL_API_KEY: "unused",
    AGENT_MODEL_BASE_URL: "https://unused.invalid", AGENT_MODEL_NAME: "isolated",
  });
  store = new NativeSessionStore(directory);
  host = new HarnessHost(config, () => { throw new Error("日志不得执行模型"); }, store, []);
  me = vi.spyOn(BackendClient.prototype, "getMe").mockResolvedValue({
    ...TEST_ACTOR, role_code: "ADMIN", modules: ["query-runs"],
  });
  task = vi.spyOn(BackendClient.prototype, "getTask").mockImplementation(readTask);
  scope = vi.spyOn(BackendClient.prototype, "resolveBusinessField").mockImplementation(
    (_field, codes) => Promise.resolve({ status: "resolved", value: { codes } }),
  );
  evaluations = new EvaluationService(new EvaluationStore(directory), createSessionEvaluationClient(() => {
    throw new Error("日志不得触发测评");
  }), config);
  app = createApp(config, host, store, evaluations);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await host.close();
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

const get = (suffix = "") => app.request("/query-logs" + suffix, {
  headers: { Authorization: "Bearer fixture" },
});
async function list(params = ""): Promise<ReturnType<typeof filterLogSessions>> {
  const response = await get("?" + params);
  expect(response.status).toBe(200);
  return await response.json() as ReturnType<typeof filterLogSessions>;
}

async function fixture(
  statuses: (OperationResultRecord["status"] | "running" | "unknown")[],
  taskCount = 1, owner = TEST_ACTOR.id,
) {
  const session = await store.create(TEST_ACTOR.id);
  await session.setValue(value<string>("askmetric", "owner"), owner, ctx);
  await session.setName("示例日志", ctx);
  const branch = await session.createBranch("main", null, ctx);
  for (const [index, status] of statuses.entries()) {
    const startedAt = Date.now() + index * 5000;
    const operationId = "op-" + index;
    const user = {
      role: "user" as const, content: "内部输入", displayText: "问题" + index,
      businessProtocol: "semantic_v2", timestamp: startedAt,
    };
    const prompt = await branch.appendMessage(user, ctx);
    await session.setValue(operationMeta(operationId), {
      operationId, startedAt, lane: "main", sourceTipId: null,
      intent: { kind: "run", promptEntryIds: [prompt] },
    }, ctx);
    const tasks = Array.from({ length: taskCount }, (_, i) => {
      const id = operationId + "-task-" + i;
      return { task_id: id, result_id: id + "-result" };
    });
    await branch.appendMessage({
      role: "toolResult", toolCallId: "delivery-" + index, toolName: "runtime_finalize_turn",
      content: [], timestamp: startedAt, isError: false,
      details: {
        kind: "runtime_delivery", version: 1, status: "delivered", operation_id: operationId,
        outcome: "result", source_call_ids: [], public_answer: answer,
        history_sources: { tasks, organizationScopes: [["scope"]] },
      },
    }, ctx);
    const tipId = await branch.appendMessage({
      role: "assistant", content: [{ type: "text", text: "不展示的草稿" }], api: "openai-completions",
      provider: "fixture", model: "fixture", timestamp: startedAt + 1, stopReason: "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }, ctx);
    if (status === "running") {
      await session.setValue(value("askmetric", "request/" + index), {
        operationId, createdAt: startedAt, execution: { capture_complete: true, ended_at: null },
      }, ctx);
    } else if (status !== "unknown") {
      await session.setValue(operationResult(operationId), {
        operationId, kind: "run", status, tipId, fromTipId: null, startedAt, endedAt: startedAt + 1000 * (index + 1),
      }, ctx);
    }
  }
  await store.release(TEST_ACTOR.id, session.metadata.id);
  return session.metadata;
}

it("共享库单轮诊断按会话归属读取，只有全行日志账号能跨用户，删除后不可见", async () => {
  // 在内存库执行实际的会话关联和筛选，不能让查询桩预先决定可见性。
  const db = new DatabaseSync(":memory:");
  const shared = new DatabaseSessionStore(directory, {
    query(sql, params = []) {
      if (!params.every((v) => typeof v === "string" || typeof v === "number"))
        throw new Error("意外的诊断查询参数");
      return Promise.resolve(db.prepare(sql).all(...params));
    },
    execute: () => Promise.reject(new Error("诊断不能写入")),
    transaction: () => Promise.reject(new Error("诊断不能获取写租约")),
    now: () => Promise.resolve(Date.now()),
    close: () => Promise.resolve(db.close()),
  });
  try {
    db.exec(`
      CREATE TABLE agent_sessions (session_id TEXT, owner_user_id TEXT, deleted INTEGER);
      CREATE TABLE agent_session_records (session_id TEXT, kind TEXT, namespace_name TEXT, address_key TEXT, data_json TEXT);
      INSERT INTO agent_sessions VALUES ('s1', 'owner', 0);
    `);
    db.prepare("INSERT INTO agent_session_records VALUES ('s1','value',?,'round/r1',?)").run(
      DIAGNOSTIC_NAMESPACE,
      JSON.stringify({ value: {
        session_id: "s1", request_id: "r1", schema_version: 1, events: [],
        expires_at: Date.now() + 60000, capture_warnings: [], summary: {},
      } }),
    );
    const api = new Hono<{ Variables: { user: typeof TEST_ACTOR; token: string } }>();
    const actor = { ...TEST_ACTOR, id: "owner", role_code: "ADMIN", modules: ["query-runs"], can_query_all_organizations: false };
    api.use("*", async (c, next) => { c.set("user", actor); await next(); });
    api.route("/diagnostics", createDiagnosticRoutes(host, shared));
    const read = (round = "r1") => api.request(`/diagnostics/s1/rounds/${round}`);
    expect(await (await read()).json()).toMatchObject({ session_id: "s1", request_id: "r1" });
    const missing = await read("missing");
    expect(missing.status).toBe(404);
    actor.id = "other";
    const denied = await read();
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual(await missing.json());
    actor.can_query_all_organizations = true;
    expect(await (await read()).json()).toMatchObject({ session_id: "s1", request_id: "r1" });
    actor.modules = [];
    expect((await read()).status).toBe(403);
    actor.modules = ["query-runs"];
    db.exec("UPDATE agent_sessions SET deleted = 1");
    expect((await read()).status).toBe(404);
  } finally {
    await shared.close();
  }
});

describe("文件模式问数日志列表", () => {
  it("普通账号获准使用日志后可查看本人诊断，回收模块后接口立即拒绝", async () => {
    const long = await fixture(["failed", "completed"]);
    const short = await fixture(["completed"]);
    const page = await list("order=asc&page_size=1&include_anomalies=true");
    expect(page.items[0]?.session_id).toBe(short.id);
    expect(page.items[0]).toHaveProperty("anomaly_count", 0);
    expect((await list("order=asc&page_size=1&page=2")).items[0]?.session_id).toBe(long.id);
    expect((await get("/diagnostics?order=desc")).status).toBe(200);
    expect((await get("?order=invalid")).status).toBe(400);
    me.mockResolvedValue(TEST_ACTOR);
    expect((await get("?anomalies_only=true")).status).toBe(403);
    expect((await get("/diagnostics?order=desc")).status).toBe(403);
    expect((await get("/" + short.id)).status).toBe(403);
    for (const path of ["/evaluations/datasets", "/model-diagnostics", "/query-logs"]) {
      const result = await app.request(path, { headers: { Authorization: "Bearer test" } });
      expect(result.status).toBe(403);
    }
  });

  it("两张列表区分最终失败、已恢复及过期的过程异常，筛选与归属均在分页前生效", async () => {
    me.mockResolvedValue({ ...TEST_ACTOR, role_code: "SYSTEM_ADMIN", can_query_all_organizations: true });
    const recovered = await fixture(["completed"]);
    const expired = await fixture(["completed"]);
    await fixture(["failed"]);
    for (const file of [recovered, expired]) {
      const session = await store.open(TEST_ACTOR.id, file);
      await session.setValue(value(DIAGNOSTIC_NAMESPACE, "round/r1"), {
        session_id: file.id, request_id: "r1", schema_version: 1,
        started_at: Date.now(), expires_at: Date.now() + (file === expired ? -1 : 60000),
        has_anomaly: true, capture_status: "finalized", outcome: "completed",
        events: [], capture_warnings: [], summary: {},
      }, ctx);
      await store.release(TEST_ACTOR.id, file.id);
    }
    const alerts = await list("anomalies_only=true&page_size=1");
    expect(alerts.total).toBe(2);
    expect(alerts.stats.failed_rounds).toBe(1);
    const result = await list("status=success&anomalies_only=true");
    expect(result.items).toMatchObject([{session_id: recovered.id, status:"success", anomaly_count:1}]);
    expect(result.stats.failed_rounds).toBe(0);
    const response = await get("/diagnostics?order=desc&anomalies_only=true");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      total: 1, anomaly_sessions: 1, items: [{session_id: recovered.id, anomaly_count:1}],
      facets: { users: [{value:TEST_ACTOR.id}] },
    });
    expect(await (await get("/diagnostics?order=asc&org_code=other")).json()).toMatchObject({total:0,items:[]});
    expect(task).not.toHaveBeenCalled();
  });

  it("诊断列表按时间排序后，游标续页不遗漏也不重复", async () => {
    me.mockResolvedValue({ ...TEST_ACTOR, role_code: "SYSTEM_ADMIN", can_query_all_organizations: true });
    for (let i=0;i<21;i++) await fixture(["completed"],0);
    type Page = { items: {session_id:string;last_active_at:number}[]; next_cursor:string|null };
    const first = await (await get("/diagnostics?order=desc")).json() as Page;
    expect(first.items).toHaveLength(20);
    expect(first.next_cursor).toBe(first.items.at(-1)?.session_id);
    const next = await (await get("/diagnostics?order=desc&cursor=" + first.next_cursor)).json() as Page;
    expect(next.next_cursor).toBeNull();
    const all = [...first.items,...next.items];
    expect(new Set(all.map(i=>i.session_id)).size).toBe(21);
    expect(all.map(i=>i.last_active_at)).toEqual(all.map(i=>i.last_active_at).sort((a,b)=>b-a));
  });

  it("管理员审计分别记录请求总耗时和身份校验耗时，不记录搜索内容", async () => {
    me.mockResolvedValueOnce({ ...TEST_ACTOR, role_code: "SYSTEM_ADMIN" });
    const audit = vi.spyOn(console, "info").mockImplementation(() => {});
    await list("search=private-query");
    const record = audit.mock.calls.find(([message]) => String(message).includes("query_log_audit_access"));
    expect(record).toBeDefined();
    const event = JSON.parse(String(record?.[0])) as {
      timings_ms: { auth_ms: number; total_ms: number };
    };
    expect(event).toMatchObject({ action: "list", http_status: 200 });
    expect(event.timings_ms.auth_ms).toBeGreaterThanOrEqual(0);
    expect(event.timings_ms.total_ms).toBeGreaterThanOrEqual(event.timings_ms.auth_ms);
    expect(record?.[0]).not.toContain("private-query");
  });

  it("跨页统计包含失败轮次，默认列表不查任务和机构，不返回明细", async () => {
    const a = await fixture(["failed", "completed"]);
    await fixture(["aborted"]);
    await fixture(["completed"], 0, "other-owner");
    const scan = vi.spyOn(store, "list");
    const result = await list("page_size=1");
    expect(scan).toHaveBeenCalledTimes(1);
    expect(result.stats).toEqual({ sessions: 2, rounds: 3, failed_rounds: 1, average_duration_ms: 4000 / 3 });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      session_id: a.id, round_count: 2, failed_count: 1, last_question: "问题1", status: "success", matched_text: null,
    });
    expect(JSON.stringify(result)).not.toMatch(/内部输入|仅授权后|task_ids|answers|op-0-task/);
    expect((await list("page_size=1&page=2")).items[0]?.status).toBe("cancelled");
    expect((await list("errors_only=true")).total).toBe(1);
    expect((await list("status=failed")).total).toBe(0);
    expect((await list("user_id=other-owner")).total).toBe(0);
    expect((await list("org_code=other&search=secret")).total).toBe(0);
    expect(task).not.toHaveBeenCalled();
    expect(scope).not.toHaveBeenCalled();
  });

  it("只复用未变化的终态摘要，改名、删除和切换账号后不读旧摘要", async () => {
    const file = await fixture(["completed"]);
    await fixture(["failed"]);
    const open = vi.spyOn(store, "open");
    expect((await list()).total).toBe(2);
    expect((await list()).total).toBe(2);
    expect(open).toHaveBeenCalledTimes(2);
    const session = await store.open(TEST_ACTOR.id, file);
    await session.setName("改名后", ctx);
    await store.release(TEST_ACTOR.id, file.id);
    open.mockClear();
    expect((await list("status=success")).items[0]?.title).toBe("改名后");
    expect(open).toHaveBeenCalledTimes(1);
    me.mockResolvedValueOnce({ ...TEST_ACTOR, id: "other-owner", role_code: "ADMIN", modules: ["query-runs"] });
    expect((await list()).total).toBe(0);
    await store.delete(TEST_ACTOR.id, file);
    expect((await list()).total).toBe(1);
  });

  it("执行中的会话结束后按终态刷新，未知状态不当作正在执行", async () => {
    const file = await fixture(["running"]);
    await fixture(["unknown"]);
    expect((await list("status=running")).total).toBe(1);
    expect((await list("status=unknown")).total).toBe(1);
    const session = await store.open(TEST_ACTOR.id, file);
    await session.setValue(operationResult("op-0"), {
      operationId: "op-0", kind: "run", status: "completed", fromTipId: null, tipId: null,
      startedAt: file.createdAt, endedAt: file.createdAt + 6000,
    }, ctx);
    await store.release(TEST_ACTOR.id, file.id);
    expect((await list("status=running")).total).toBe(0);
    expect((await list()).stats.average_duration_ms).toBe(6000);
  });

  it("首次全文检索只打开一次文件，命中旧问题后列表仍展示最新问题", async () => {
    const file = await fixture(["completed", "completed"]);
    const open = vi.spyOn(store, "open");
    const searched = await list("search=" + encodeURIComponent("问题0"));
    expect(searched.items[0]).toMatchObject({ last_question: "问题1", matched_text: "问题0" });
    expect(open).toHaveBeenCalledTimes(1);
    expect((await list()).items[0]?.matched_text).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
    vi.spyOn(evaluations, "listSessionIds").mockResolvedValue([file.id]);
    expect((await list()).total).toBe(0);
    expect((await get("/" + file.id)).status).toBe(404);
    expect((await app.request("/query-logs")).status).toBe(401);
  });

  it("详情和全文检索按当次权限复核，撤权后不回显正文，服务异常不放行", async () => {
    const file = await fixture(["completed"]);
    await list();
    expect((await list("search=" + encodeURIComponent(answer))).items[0]?.matched_text).toBe(answer);
    expect(task).toHaveBeenCalledTimes(1);
    expect(scope).toHaveBeenCalledTimes(1);
    const detail = await get("/" + file.id);
    expect(detail.status).toBe(200);
    const body = await detail.json() as LogSession;
    expect(body.rounds[0]?.answers).toContain(answer);
    task.mockRejectedValueOnce(new BackendApiError(403, "已撤权"));
    expect((await list("search=" + encodeURIComponent(answer))).total).toBe(0);
    scope.mockResolvedValueOnce({ status: "resolved", value: { codes: [] } });
    const restricted = await get("/" + file.id);
    expect(restricted.status).toBe(200);
    const denied = await restricted.json() as LogSession;
    expect(denied.rounds[0]).toMatchObject({ access_restricted: true, task_ids: [] });
    expect(JSON.stringify(denied)).not.toContain(answer);
    task.mockRejectedValueOnce(new BackendApiError(503, "暂不可用"));
    expect((await get("/" + file.id)).status).toBe(503);
  });

  it("跨会话和轮次共享最多八个复核请求，保留所有核验", async () => {
    await fixture(["completed", "completed"], 9);
    await fixture(["completed"], 9);
    let active = 0, peak = 0;
    task.mockImplementation(async id => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return readTask(id);
    });
    expect((await list("search=" + encodeURIComponent(answer))).total).toBe(2);
    expect(task).toHaveBeenCalledTimes(27);
    expect(peak).toBeLessThanOrEqual(8);
  });

  it("旧会话只按归属展示，近七天先排除旧记录，全时间搜索仍需复核", async () => {
    const legacy = {
      userId: TEST_ACTOR.id, id: "old", title: "旧记录", createdAt: 1, lastActiveAt: 1,
      messages: [
        { role: "user", content: "旧问题" },
        { role: "toolResult", toolName: "metric_read", details: {
          kind: "metric_read", status: "succeeded", task_id: "old", result_id: "old-result",
        } },
        { role: "assistant", content: answer },
      ],
    };
    await writeFile(join(directory, "old.json"), JSON.stringify(legacy));
    await writeFile(join(directory, "other.json"), JSON.stringify({ ...legacy, id: "other", userId: "another" }));
    expect((await list("search=" + encodeURIComponent(answer))).total).toBe(0);
    expect((await list("range=all")).items).toMatchObject([{ legacy: true, last_question: "旧问题" }]);
    expect(task).not.toHaveBeenCalled();
    expect((await list("range=all&search=" + encodeURIComponent(answer))).total).toBe(1);
    expect(task).toHaveBeenCalledTimes(1);
  });
});

it("个人问数只读本人问题，不能继承旧管理授权，记录不触发续跑或展示诊断", async () => {
  const own = await fixture(["completed", "completed"]);
  const excluded = await fixture(["completed"]);
  vi.spyOn(evaluations, "listSessionIds").mockResolvedValue([excluded.id]);
  const resume = vi.spyOn(host, "resumeOpenOperations");
  const headers = { Authorization: "Bearer fixture" };
  me.mockResolvedValue({ ...TEST_ACTOR, modules: ["query-runs", "llm"], can_query_all_organizations: true });
  expect((await get()).status).toBe(403);
  expect((await get("/diagnostics")).status).toBe(403);
  const route = "/me/question-history";
  const page = await app.request(route, { headers });
  expect(page.status).toBe(200);
  const result = await page.json() as { items: { asked_at: number }[] };
  expect(result.items.map(({ asked_at, ...row }) => {
    expect(asked_at).toBeGreaterThan(0);
    return row;
  })).toEqual([1, 0].map(turn => ({question: "问题" + turn, session_id: own.id, turn})));
  const path = "/sessions/" + own.id + "?view=history&resume=true";
  const detail = await app.request(path, { headers });
  expect(detail.status).toBe(200);
  const body = await detail.text();
  expect(body).toContain(answer);
  expect(body).toContain('"legacy":true');
  expect(body).not.toMatch(/内部输入|不展示的草稿|runtime_finalize_turn|history_sources|executions|timings_ms/);
  expect(resume).not.toHaveBeenCalled();
  me.mockResolvedValue({ ...TEST_ACTOR, id: "other-owner", role_code: "SYSTEM_ADMIN", can_query_all_organizations: true });
  expect(await (await app.request(route + "?user_id=user-1", { headers })).json()).toEqual({ items: [] });
  expect((await app.request(path, { headers })).status).toBe(404);
});
