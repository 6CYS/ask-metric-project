import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackendClient } from "../src/backendClient.js";
import { loadConfig } from "../src/config.js";
import {
  agentRuntimeImportDocument,
  databaseAgentRuntimeSnapshot,
  materializeAgentRuntime,
  validateAgentRuntime,
} from "../src/databaseAgentRuntime.js";
import { createAskMetricModels } from "../src/models.js";
import { loadRuntimeConfig } from "../src/nacosConfig.js";
import { encryptConfigValue } from "../src/sm4ConfigCrypto.js";
import { HarnessHost } from "../src/harnessHost.js";
import { NativeSessionStore } from "../src/nativeSessions.js";
import { createConversationReplyTool, CONVERSATION_REPLY } from "../src/tools/turnContract.js";
import { TEST_ACTOR } from "../src/tools/testUtils.js";

const reference = (letter: string) => "AGENT_MODEL_API_KEY_" + letter.repeat(32);
const first = reference("A");
const second = reference("B");
const master = randomBytes(16);
const base = loadConfig({
  BUSINESS_CONFIGURATION_STORAGE: "database",
  AGENT_MODEL_API_KEY: "startup",
});
const backend = new BackendClient("https://backend.test", "test", 5000);
const source = agentRuntimeImportDocument(
  loadConfig({
    AGENT_MODEL_BASE_URL: "https://gateway.test/v1",
    AGENT_MODEL_NAME: "model",
  }),
);
const snapshot = (version: string, ref: string) => ({
  version_id: version,
  document: { ...source, model: { ...source.model, apiKeyEnv: ref } },
});
const nacos = {
  NACOS_CONFIG_ENABLED: "true",
  NACOS_CONFIG_GROUP: "test",
  NACOS_SERVER_ADDR: "nacos.test",
  ASK_METRIC_CONFIG_SM4_KEY: master.toString("hex"),
  BUSINESS_CONFIGURATION_STORAGE: "database",
};
function nacosResponse(document: Record<string, unknown>) {
  return Response.json({ code: 0, data: { content: JSON.stringify(document) } });
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.stubEnv("ASK_METRIC_CONFIG_SM4_KEY_FILE", undefined);
  for (const [name, value] of Object.entries(nacos)) vi.stubEnv(name, value);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("问数密钥版本", () => {
  it("同一进程的新轮切换引用，重开旧轮仍绑定旧密钥，快照和运行参数序列化均无凭据", async () => {
    const security = {
      [first]: encryptConfigValue("version-a", master),
      [second]: encryptConfigValue("version-b", master),
    };
    const reads: Request[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      reads.push(new Request(url, init));
      return Promise.resolve(nacosResponse(security));
    });
    vi.spyOn(backend, "agentRuntimeSnapshot")
      .mockResolvedValueOnce(snapshot("v1", first))
      .mockResolvedValueOnce(snapshot("v2", second))
      .mockResolvedValueOnce(snapshot("v1", first))
      .mockResolvedValueOnce(snapshot("legacy", "AGENT_MODEL_API_KEY"));
    const a = await databaseAgentRuntimeSnapshot(backend);
    const b = await databaseAgentRuntimeSnapshot(backend);
    const old = await databaseAgentRuntimeSnapshot(backend, "v1");
    const legacy = await databaseAgentRuntimeSnapshot(backend);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.length).toBeLessThanOrEqual(3);
    expect(
      reads.every((r) => r.redirect === "error" && r.url.includes("agent_security.json")),
    ).toBe(true);
    const configs = [a, b, old, legacy].map((s) => materializeAgentRuntime(base, s.document));
    expect(configs.map((c) => c.model.apiKey)).toEqual([
      "version-a",
      "version-b",
      "version-a",
      "startup",
    ]);
    expect(JSON.stringify([a, b, old, legacy, configs])).not.toMatch(/ENC\[|version-[ab]|startup/);
    expect(() => materializeAgentRuntime(base, structuredClone(a.document))).toThrow();
  });

  it("启动识别版本引用但不选作默认凭据，拒绝 Nacos 中的明文", async () => {
    const run = (value: string) =>
      loadRuntimeConfig(nacos, (url) =>
        Promise.resolve(
          nacosResponse(
            typeof url === "string" && url.includes("agent_security")
              ? {
                  [first]: value,
                  AGENT_MODEL_API_KEY: encryptConfigValue("legacy", master),
                }
              : {},
          ),
        ),
      );
    expect((await run(encryptConfigValue("other", master))).model.apiKey).toBe("legacy");
    await expect(run("plaintext")).rejects.toThrow("SM4");
  });

  it.each([
    {},
    { [first]: "sensitive-value" },
    { [first]: "ENC[SM4:v1:bad]" },
    { [first]: encryptConfigValue("sensitive-value", randomBytes(16)) },
  ])("缺失、明文、损坏或主密钥不匹配均拒绝，错误不带配置内容", async (security) => {
    vi.spyOn(backend, "agentRuntimeSnapshot").mockResolvedValue(snapshot("v1", first));
    vi.stubGlobal("fetch", () => Promise.resolve(nacosResponse(security)));
    const request = databaseAgentRuntimeSnapshot(backend);
    await expect(request).rejects.toMatchObject({
      code: "AGENT_MODEL_CREDENTIAL_UNAVAILABLE",
    });
    await expect(request).rejects.not.toThrow(/sensitive-value|ENC\[|startup|AGENT_MODEL_API_KEY/);
  });

  it("配置服务不可用时不回退旧密钥，取消不尝试下一节点", async () => {
    vi.stubEnv("NACOS_SERVER_ADDR", "a.test,b.test");
    vi.spyOn(backend, "agentRuntimeSnapshot").mockResolvedValue(snapshot("v1", first));
    const controller = new AbortController();
    const request = vi.fn(() => {
      controller.abort();
      return Promise.reject(new Error("private"));
    });
    vi.stubGlobal("fetch", request);
    await expect(
      databaseAgentRuntimeSnapshot(backend, undefined, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("独立部署支持默认和指定密文目录，引用不得越出目录", async () => {
    const root = await mkdtemp(join(tmpdir(), "metric-key-"));
    try {
      vi.stubEnv("NACOS_CONFIG_ENABLED", "false");
      vi.stubEnv("ASK_METRIC_CONFIG_SM4_KEY", undefined);
      vi.stubEnv("ASK_METRIC_CONFIG_SM4_KEY_FILE", join(root, "master.key"));
      vi.stubEnv("ASK_METRIC_AGENT_CREDENTIAL_DIR", undefined);
      await writeFile(join(root, "master.key"), master.toString("hex"));
      const folder = join(root, "agent-model-credentials");
      await mkdir(folder);
      await writeFile(join(folder, first + ".key"), encryptConfigValue("local", master));
      await writeFile(join(root, second + ".key"), encryptConfigValue("custom", master));
      vi.spyOn(backend, "agentRuntimeSnapshot")
        .mockResolvedValueOnce(snapshot("v1", first))
        .mockResolvedValueOnce(snapshot("v2", second))
        .mockResolvedValueOnce(snapshot("v3", first));
      const local = await databaseAgentRuntimeSnapshot(backend);
      expect(materializeAgentRuntime(base, local.document).model.apiKey).toBe("local");
      vi.stubEnv("ASK_METRIC_AGENT_CREDENTIAL_DIR", root);
      const custom = await databaseAgentRuntimeSnapshot(backend);
      expect(materializeAgentRuntime(base, custom.document).model.apiKey).toBe("custom");
      await expect(databaseAgentRuntimeSnapshot(backend)).rejects.toMatchObject({
        code: "AGENT_MODEL_CREDENTIAL_UNAVAILABLE",
      });
      for (const invalid of ["../master", first + "/x", first + "\n", reference("G"), "PATH"]) {
        expect(() => validateAgentRuntime(snapshot("test", invalid).document)).toThrow();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("问数 SDK 请求", () => {
  it("同一原生会话与模型名下，轮换密钥和温度在下一轮实际请求中生效", async () => {
    const directory = await mkdtemp(join(tmpdir(), "metric-key-session-"));
    const store = new NativeSessionStore(directory);
    const host = new HarnessHost(
      base,
      (authorize, config = base) => createAskMetricModels(config, authorize),
      store,
      [createConversationReplyTool()],
      {
        getSkillSnapshot: () => Promise.resolve({ version_id: "skills", skills: [] }),
        getRuntimeSnapshot: (client, version, prompt) =>
          databaseAgentRuntimeSnapshot(client, version, undefined, prompt),
      },
    );
    const next = snapshot("v2", second);
    next.document.model.extraBody = { temperature: 0.25 };
    vi.spyOn(backend, "agentRuntimeSnapshot")
      .mockResolvedValueOnce(snapshot("v1", first))
      .mockResolvedValueOnce(next);
    vi.spyOn(BackendClient.prototype, "searchBusinessKnowledge").mockResolvedValue({
      revision: "a".repeat(64),
      entries: [],
    });
    const security = {
      [first]: encryptConfigValue("version-a", master),
      [second]: encryptConfigValue("version-b", master),
    };
    const calls: Request[] = [];
    vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.includes("agent_security.json"))
        return Promise.resolve(nacosResponse(security));
      if (new URL(request.url).hostname === "backend.test")
        return Promise.resolve(Response.json({ status: "unresolved" }));
      calls.push(request);
      const chunk = (delta: Record<string, unknown>, finish: string | null) =>
        "data: " +
        JSON.stringify({
          id: "turn",
          object: "chat.completion.chunk",
          model: "model",
          created: 1,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) +
        "\n\n";
      const delta = {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "reply-" + calls.length,
            type: "function",
            function: {
              name: CONVERSATION_REPLY,
              arguments: JSON.stringify({ reply_type: "greeting" }),
            },
          },
        ],
      };
      return Promise.resolve(
        new Response(chunk(delta, null) + chunk({}, "tool_calls") + "data: [DONE]\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        }),
      );
    });
    try {
      const session = await host.createSession(TEST_ACTOR);
      for (const request_id of ["one", "two"]) {
        const result = await host.runPrompt(
          session,
          { protocol_version: 3, request_id, message: "你好" },
          { actor: TEST_ACTOR, backend },
        );
        expect(result).toMatchObject({ ok: true, outcome: { kind: "settled" } });
      }
      expect(calls.every((r) => r.url === "https://gateway.test/v1/chat/completions")).toBe(true);
      expect(calls.map((r) => r.headers.get("authorization"))).toEqual([
        "Bearer version-a",
        "Bearer version-b",
      ]);
      expect(await calls[0]?.json()).toMatchObject({ temperature: 0 });
      expect(await calls[1]?.json()).toMatchObject({ temperature: 0.25 });
      expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toMatch(/version-[ab]|ENC\[/);
    } finally {
      await host.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { extra: {}, expected: 0 },
    { extra: { temperature: null }, expected: undefined },
    { extra: { temperature: 0.4 }, expected: 0.4 },
  ])(
    "温度配置 $extra，思考开关与采样参数按原字段传给模型，禁止重定向",
    async ({ extra, expected }) => {
      const config = materializeAgentRuntime(base, {
        ...source,
        model: {
          ...source.model,
          extraBody: { ...extra, thinking: { type: "enabled" }, top_p: 0.8, top_k: 12 },
        },
      });
      const { model, models } = createAskMetricModels(config);
      const requests: Request[] = [];
      await models
        .streamSimple(
          model,
          { messages: [{ role: "user", content: "检查", timestamp: 1 }] },
          {
            fetch: (input, init) => {
              requests.push(new Request(input, init));
              return Promise.resolve(
                new Response("data: [DONE]\n\n", {
                  headers: { "Content-Type": "text/event-stream" },
                }),
              );
            },
            maxRetries: 0,
          },
        )
        .result();
      expect(requests).toHaveLength(1);
      expect(requests[0]?.redirect).toBe("error");
      const body: unknown = await requests[0]?.json();
      expect(body).toMatchObject({ thinking: { type: "enabled" }, top_p: 0.8, top_k: 12 });
      if (expected === undefined) expect(body).not.toHaveProperty("temperature");
      else expect(body).toHaveProperty("temperature", expected);
    },
  );
});
