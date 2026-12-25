import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { DatabaseEvaluationStore } from "../src/evaluation/databaseStore.js";
import type { TurnJudge } from "../src/evaluation/scoring.js";
import { EvaluationService } from "../src/evaluation/service.js";
import type {
  EvaluationJudgment,
  EvaluationRun,
  SessionEvaluationClient,
} from "../src/evaluation/types.js";
import type { SessionDatabase, SessionSql } from "../src/sessionDatabase.js";

// 仅隔离数据库驱动。SQLite 内存库串行执行短事务，不模拟 GoldenDB 的真实锁等待。
function testDatabase() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE evaluation_runs (owner_user_id TEXT, id TEXT, revision INTEGER, status TEXT, created_at TEXT,
      content_json TEXT, deleted INTEGER, PRIMARY KEY(owner_user_id, id));
    CREATE TABLE evaluation_reviews (owner_user_id TEXT, run_id TEXT, turn_id TEXT, content_json TEXT,
      PRIMARY KEY(owner_user_id, run_id, turn_id));
    CREATE TABLE evaluation_execution_slots (slot_key TEXT PRIMARY KEY CHECK(length(slot_key)<=32),
      owner_user_id TEXT, run_id TEXT, lease_owner TEXT, lease_token INTEGER NOT NULL, lease_until_ms INTEGER NOT NULL,
      cancel_requested INTEGER NOT NULL, cancel_confirmed INTEGER NOT NULL);
    INSERT INTO evaluation_execution_slots VALUES ('batch', NULL, NULL, NULL, 0, 0, 0, 0);
  `);
  const clock = { now: 100 };
  const bind = (args: readonly unknown[]) =>
    args.map((v) => {
      if (v === null || typeof v === "string" || typeof v === "number") return v;
      throw new Error("SQL 参数无效");
    });
  const sql: SessionSql = {
    now: () => Promise.resolve(clock.now),
    query: (statement, args = []) =>
      Promise.resolve(db.prepare(statement.replace(/ FOR UPDATE$/u, "")).all(...bind(args))),
    execute: (statement, args = []) => {
      db.prepare(statement).run(...bind(args));
      return Promise.resolve();
    },
  };
  let queue = Promise.resolve();
  const database: SessionDatabase = {
    ...sql,
    transaction(operation) {
      const done = queue.then(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = await operation(sql);
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      });
      queue = done.then(
        () => {},
        () => {},
      );
      return done;
    },
    close: () => {
      db.close();
      return Promise.resolve();
    },
  };
  afterEachCleanup.push(() => db.close());
  return { database, clock };
}
const afterEachCleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of afterEachCleanup.splice(0)) close();
});

function judgment(score: EvaluationJudgment["score"]): EvaluationJudgment {
  return { score, reason: "隔离判分", updated_at: "2026-12-01T00:01:00.000Z", model: "judge" };
}
function pauseJudge() {
  let resume: (value: EvaluationJudgment) => void = () => {
    throw new Error("尚未开始评分");
  };
  const judge: TurnJudge = ({ signal }) =>
    new Promise((resolve, reject) => {
      resume = resolve;
      signal.addEventListener("abort", () => reject(new Error("已取消")), { once: true });
    });
  return { judge, finish: () => resume(judgment(0.5)) };
}
function cluster() {
  const { database, clock } = testDatabase();
  const firstStore = new DatabaseEvaluationStore(database);
  const cancelTurn = vi.fn(() => Promise.resolve());
  const client: SessionEvaluationClient = {
    createSession: () => Promise.reject(new Error("不能新增会话")),
    deleteSession: () => Promise.reject(new Error("不能删除会话")),
    executeTurn: () => Promise.reject(new Error("不能重新问数")),
    readTurn: () => Promise.resolve([]),
    readTurns: (_token, _session, ids) =>
      Promise.resolve(
        ids.map((entry_id) => [
          { role: "user", entry_id, text: "问", timestamp: null },
          {
            role: "tool",
            entry_id: "receipt",
            tool_call_id: "reply",
            tool: "reply",
            is_error: false,
            details: { kind: "conversation_reply", status: "answered" },
            timestamp: null,
          },
          { role: "assistant", entry_id: "answer", text: "答", tools: [], timestamp: null },
        ]),
      ),
    cancelTurn,
  };
  const config = loadConfig({
    AGENT_MODEL_NAME: "isolated",
    AGENT_MODEL_BASE_URL: "https://unused.invalid",
    AGENT_MODEL_API_KEY: "unused",
  });
  const judge = vi.fn<TurnJudge>(() => Promise.resolve(judgment(1)));
  const node = () =>
    new EvaluationService(new DatabaseEvaluationStore(database), client, config, { judge });
  const questions = ["q1", "q2"].map((id) => ({ id, question: "问", expected: "答" }));
  const run: EvaluationRun = {
    id: "test",
    name: "隔离",
    status: "completed",
    version_label: "",
    data_label: "",
    model: "isolated",
    config_hash: "config",
    dataset: {
      id: "d",
      name: "题集",
      description: "",
      version: 1,
      updated_at: "now",
      groups: [{ id: "g", name: "组", turns: questions }],
    },
    dataset_hash: "dataset",
    actor: { id: "user", name: "隔离", role_code: "user", org_code: "org" },
    created_at: "now",
    finished_at: "now",
    turns: questions.map((q) => ({
      ...q,
      group_id: "g",
      status: "completed",
      session_id: "session",
      request_id: q.id,
      started_at: null,
      finished_at: null,
      review: null,
      result: {
        status: "completed",
        run_status: "completed",
        answer_status: "ok",
        operation_id: q.id,
        user_entry_id: q.id,
        error_code: null,
        error_message: null,
        timings_ms: {},
      },
    })),
  };
  const rejudge = (service: EvaluationService, id = "q1") =>
    service.rejudge("user", "example", run.id, id);
  const leases = () =>
    database.query("SELECT * FROM evaluation_execution_slots WHERE slot_key <> 'batch'");
  return { firstStore, run, node, rejudge, judge, clock, cancelTurn, leases };
}

it("异节点同题只请求一次，其他题可独立评分且保留人工复核", async () => {
  const { firstStore, run, node, rejudge, judge, leases } = cluster();
  await firstStore.saveRun("user", run);
  const gate = pauseJudge();
  judge.mockImplementationOnce(gate.judge);
  const first = rejudge(node());
  await vi.waitFor(() => expect(judge).toHaveBeenCalledOnce());
  await expect(rejudge(node())).rejects.toMatchObject({ status: 409 });
  expect(judge).toHaveBeenCalledOnce();
  await rejudge(node(), "q2");
  await firstStore.reviewTurn("user", "test", "q1", {
    simple: true,
    verdict: "failed",
    note: "核对",
    updated_at: "now",
    reviewer: "user",
  });
  gate.finish();
  await first;
  const saved = await firstStore.getRun("user", "test");
  expect(saved.turns.map((t) => t.ai_score?.score)).toEqual([0.5, 1]);
  expect(saved.turns[0]?.review?.verdict).toBe("failed");
  expect(await leases()).toHaveLength(0);
});
it("租约过期可接管，旧持有人既不能写分也不能释放新租约", async () => {
  const { firstStore, run, node, rejudge, judge, clock, leases } = cluster();
  await firstStore.saveRun("user", run);
  const old = pauseJudge(),
    current = pauseJudge();
  judge.mockImplementationOnce(old.judge).mockImplementationOnce(current.judge);
  const first = rejudge(node());
  await vi.waitFor(() => expect(judge).toHaveBeenCalledOnce());
  clock.now += 65_000;
  const second = rejudge(node());
  await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(2));
  old.finish();
  await expect(first).rejects.toMatchObject({ status: 409 });
  await expect(rejudge(node())).rejects.toMatchObject({ status: 409 });
  current.finish();
  await second;
  expect(await leases()).toHaveLength(0);
});
it("重评失败保留原分并释放租约，节点关闭会中止独立重评", async () => {
  const { firstStore, run, node, rejudge, judge, leases } = cluster();
  await firstStore.saveRun("user", run);
  await rejudge(node());
  judge.mockRejectedValueOnce(new Error("不可用"));
  await expect(rejudge(node())).rejects.toMatchObject({ status: 503 });
  expect(await leases()).toHaveLength(0);
  const active = node();
  const pending = pauseJudge();
  judge.mockImplementationOnce(pending.judge);
  const interrupted = rejudge(active).catch(() => null);
  await vi.waitFor(() => expect(judge).toHaveBeenCalledTimes(3));
  await active.shutdown();
  pending.finish();
  expect(await interrupted).toBeNull();
  expect(await leases()).toHaveLength(0);
  expect((await firstStore.getRun("user", "test")).turns[0]?.ai_score?.score).toBe(1);
});
it.each(["completed", "running", "failed"] as const)(
  "跨节点停止保留评分前的已交付结果，接管未确认请求 %s",
  async (status) => {
    const { firstStore, run, node, clock, cancelTurn } = cluster();
    run.status = "running";
    const last = run.turns[1];
    if (!last || !last.result) throw new Error("缺少隔离轮次");
    last.status = status;
    if (status === "failed") last.result.error_code = "EVALUATION_CANCEL_UNCONFIRMED";
    await firstStore.startExecution("user", run);
    clock.now += 60_000;
    const stopped = await node().cancelRun("user", "example", run.id);
    expect(stopped.status).toBe("cancelled");
    if (status === "completed") {
      expect(cancelTurn).not.toHaveBeenCalled();
      expect(stopped.turns[1]?.status).toBe("completed");
    } else expect(cancelTurn).toHaveBeenCalledWith("example", "session", "q2");
  },
);

it("获取租约前其他节点已改分，即使时间戳相同也拒绝旧快照", async () => {
  const { firstStore, run, node, rejudge, leases } = cluster();
  const first = run.turns[0];
  if (!first) throw new Error("缺少隔离轮次");
  first.ai_score = judgment(0);
  await firstStore.saveRun("user", run);
  await rejudge(node());
  await expect(firstStore.acquireRejudge(run, first)).rejects.toMatchObject({ status: 409 });
  expect(await leases()).toHaveLength(0);
});

it("运行节点在线判分时，远端只通知停止批次并保留原生问数", async () => {
  const { firstStore, run, node, cancelTurn } = cluster();
  run.status = "running";
  await firstStore.startExecution("user", run);
  const stopped = await node().cancelRun("user", "example", run.id);
  expect(stopped.status).toBe("cancelling");
  expect(cancelTurn).not.toHaveBeenCalled();
  expect(await firstStore.maintainExecution(run)).toEqual({
    cancelRequested: true,
    cancelConfirmed: true,
  });
});
