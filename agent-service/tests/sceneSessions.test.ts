import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BackendClient } from "../src/backendClient.js";
import { loadConfig } from "../src/config.js";
import { HarnessHost } from "../src/harnessHost.js";
import { createAskMetricModels } from "../src/models.js";
import { NativeSessionStore } from "../src/nativeSessions.js";
import { createApp } from "../src/routes.js";
import {
  MemoryCommandBridge,
  runTool,
  testRequestContext,
  TEST_ACTOR,
} from "../src/tools/testUtils.js";
import { restoreAnalysisDiscovery } from "../src/analysis/bindings.js";
import { businessSnapshot } from "../src/businessView.js";
import { createConversationReplyTool, CONVERSATION_REPLY } from "../src/tools/turnContract.js";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  Type,
  type AssistantMessage,
  type Model,
  type ProviderStreams,
} from "@earendil-works/pi-ai";

afterEach(() => {
  vi.restoreAllMocks();
});

it("澄清候选使用当轮目录中的指标名，未知引用不能成为按钮", async () => {
  const request = testRequestContext(
    new BackendClient("https://unused.invalid", "unused", 1000),
    new MemoryCommandBridge(),
    { originalMessage: "查一下存款" },
  );
  restoreAnalysisDiscovery(request, [
    {
      kind: "analysis_catalog",
      status: "succeeded",
      candidate_map: [
        { code: "M1", name: "存款余额", binding_ref: "k1" },
        { code: "M2", name: "存款日均", binding_ref: "k2" },
      ],
    },
  ]);
  const clarify = async (refs: string[], missing = ["metric"]) => {
    const result: unknown = await runTool(
      createConversationReplyTool(),
      { reply_type: "clarification", missing, metric_choices: refs },
      request,
    );
    if (!result || typeof result !== "object" || !("details" in result))
      throw new Error("缺少澄清回执");
    const snapshot = businessSnapshot({ messages: [{ role: "tool", details: result.details }] });
    const [message] = snapshot.messages as { details: Record<string, unknown> }[];
    if (!message) throw new Error("业务视图未包含澄清内容");
    return message.details;
  };
  expect(await clarify(["k1", "k2"])).toMatchObject({
    kind: "conversation_reply",
    status: "answered",
    reply_type: "clarification",
    clarification: { kind: "metric_choice", names: ["存款余额", "存款日均"] },
  });
  expect(await clarify(["k1", "k1", "unknown"])).not.toHaveProperty("clarification");
  expect(await clarify(["k1", "k2"], ["metric", "period"])).not.toHaveProperty("clarification");
});

it("场景路由保留轮次标识，中途失权明确失败且不影响下一轮", async () => {
  const directory = await mkdtemp(join(tmpdir(), "scene-stream-"));
  const key = randomUUID();
  const config = loadConfig({
    AGENT_SCENE_KEY: key,
    AGENT_DATA_DIR: directory,
    AGENT_MODEL_RETRY_ENABLED: "false",
  });
  const model: Model<"openai-completions"> = {
    id: "isolated",
    name: "isolated",
    api: "openai-completions",
    provider: "isolated",
    baseUrl: "https://unused.invalid",
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  let step = 0;
  const stream: ProviderStreams["streamSimple"] = () => {
    const fail = ++step === 2;
    if (step > 3) throw new Error("unexpected retry");
    const answer: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tool-" + step,
          name: fail ? "metric_query" : CONVERSATION_REPLY,
          arguments: fail ? {} : { reply_type: "greeting" },
        },
      ],
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      stopReason: "toolUse",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const result = createAssistantMessageEventStream();
    result.push({ type: "start", partial: answer });
    result.push({ type: "done", reason: "toolUse", message: answer });
    result.end(answer);
    return result;
  };
  const models = createModels();
  models.setProvider(
    createProvider({
      id: model.provider,
      name: model.name,
      models: [model],
      auth: {
        apiKey: {
          name: "isolated",
          resolve: () => Promise.resolve({ auth: { apiKey: "unused" } }),
        },
      },
      api: { stream, streamSimple: stream },
    }),
  );
  const store = new NativeSessionStore(directory);
  const host = new HarnessHost(config, () => ({ models, model }), store, [
    createConversationReplyTool(),
    {
      name: "metric_query",
      label: "隔离",
      description: "隔离",
      parameters: Type.Object({}),
      execute: () =>
        Promise.resolve({
          content: [],
          isError: true,
          terminate: true,
          details: {
            kind: "inquiry_query_error",
            status: "error",
            error_code: "AUTH_SESSION_REPLACED",
            http_status: 401,
          },
        }),
    },
  ]);
  vi.spyOn(BackendClient.prototype, "getMe").mockResolvedValue(TEST_ACTOR);
  const app = createApp(config, host, store);
  const url = "/internal/scenes/cockpit/sessions";
  const headers = {
    Authorization: "Bearer isolated",
    "X-Ask-Scene-Key": key,
    "content-type": "application/json",
  };
  try {
    const created = await app.request(url, { method: "POST", headers });
    const { session_id: id } = (await created.json()) as { session_id: string };
    for (const [i, question] of ["你好", "本行存款", "你好"].entries()) {
      const requestId = randomUUID();
      const response = await app.request(url + "/" + id + "/prompt", {
        method: "POST",
        headers,
        body: JSON.stringify({ protocol_version: 3, request_id: requestId, message: question }),
      });
      expect(response.status).toBe(200);
      const data = await response.text();
      const payloads = data
        .split("\n")
        .filter((x) => x.startsWith("data:"))
        .map((x) => JSON.parse(x.slice(5)) as Record<string, unknown>);
      expect(payloads.at(-1)).toMatchObject({
        session_id: id,
        request_id: requestId,
        run_status: i === 1 ? "aborted" : "completed",
        answer_status: i === 1 ? "failed" : "ok",
        error_code: i === 1 ? "AUTHENTICATION_REQUIRED" : null,
      });
      const messages = payloads.at(-2)?.messages as Array<Record<string, unknown>>;
      expect(messages.filter((m) => m.role === "user").at(-1)).toMatchObject({
        request_id: requestId,
        text: question,
      });
      if (i !== 1)
        expect(messages.at(-1)).toMatchObject({
          role: "assistant",
          text: "你好！你想查询哪个银行指标？",
        });
    }
    const history = await app.request("/me/question-history", { headers });
    expect(await history.json()).toEqual({ items: [] });
  } finally {
    await host.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("单独校验场景服务凭据以及当前用户，原生入口和其他场景都不能读写该会话", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ask-scopes-"));
  const key = randomUUID();
  const config = loadConfig({ AGENT_SCENE_KEY: key, AGENT_DATA_DIR: directory });
  const store = new NativeSessionStore(directory);
  const host = new HarnessHost(config, () => createAskMetricModels(config), store, []);
  const auth = vi.spyOn(BackendClient.prototype, "getMe").mockResolvedValue(TEST_ACTOR);
  const app = createApp(config, host, store);
  const base = "/internal/scenes/cockpit";
  const headers = { Authorization: "Bearer isolated", "X-Ask-Scene-Key": key };
  const send = (path: string, method = "GET") => app.request(path, { method, headers });
  try {
    expect((await app.request(base + "/health/ready")).status).toBe(404);
    expect((await send(base + "/health/ready")).status).toBe(200);
    expect(
      (await app.request(base + "/sessions", { headers: { "X-Ask-Scene-Key": key } })).status,
    ).toBe(401);
    auth.mockResolvedValueOnce({ ...TEST_ACTOR, org_code: "" });
    expect((await send(base + "/sessions")).status).toBe(403);
    const created = await send(base + "/sessions", "POST");
    expect(created.status).toBe(201);
    const { session_id: id } = (await created.json()) as { session_id: string };
    expect(id).toMatch(/^scn_cockpit_[0-9a-f]{32}$/);
    const plain = await send("/sessions", "POST");
    const { session_id: personal } = (await plain.json()) as { session_id: string };
    expect(personal).not.toContain("scn_");
    expect(await (await send("/sessions")).json()).toMatchObject({
      items: [{ session_id: personal }],
    });
    expect(await (await send(base + "/sessions")).json()).toMatchObject({
      items: [{ session_id: id }],
    });
    expect(await (await send("/internal/scenes/risk/sessions")).json()).toEqual({ items: [] });
    expect((await send(base + "/sessions/" + personal)).status).toBe(404);
    expect((await send(base + "/sessions/" + id)).status).toBe(200);
    expect((await send(base + "/sessions/" + id, "PATCH")).status).toBe(404);
    expect((await send(base + "/sessions/" + id + "/stream")).status).toBe(404);
    expect((await send(base + "/sessions/" + id + "/cancel", "POST")).status).toBe(404);
    auth.mockResolvedValueOnce({ ...TEST_ACTOR, id: "other" });
    expect((await send(base + "/sessions/" + id)).status).toBe(404);
    for (const prefix of ["", "/internal/scenes/risk"]) {
      for (const [suffix, method] of [
        ["", "GET"],
        ["", "PATCH"],
        ["", "DELETE"],
        ["/prompt", "POST"],
        ["/stream", "GET"],
        ["/cancel", "POST"],
      ]) {
        expect((await send(prefix + "/sessions/" + id + suffix, method)).status).toBe(404);
      }
    }
    expect((await send("/sessions/" + id.toUpperCase())).status).toBe(404);
    expect((await send("/sessions/%73" + id.slice(1))).status).toBe(404);
    expect((await send(base + "/sessions/" + id, "DELETE")).status).toBe(204);
    expect((await send(base + "/sessions/" + id, "DELETE")).status).toBe(404);
    expect((await send("/sessions/" + personal + "?view=history")).status).toBe(200);
  } finally {
    await host.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
