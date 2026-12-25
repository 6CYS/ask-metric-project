/** 启动配置和按版本取用的模型密钥共用 Nacos 连接，中心故障不回退本机配置。 */
import { loadConfig, type AgentServiceConfig } from "./config.js";
import { isEncryptedConfigValue } from "./sm4ConfigCrypto.js";
import { loginNacos, readNacosConnection } from "./nacosConnection.js";

const runtimeId = "sznsznws_agent_runtime.json";
const securityId = "sznsznws_agent_security.json";
export const versionedModelKey = /^AGENT_MODEL_API_KEY_[0-9A-F]{32}$/u;
const runtimeKeys = new Set([
  "BACKEND_TIMEOUT_MS", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_NAME",
  "AGENT_EVALUATION_JUDGE_MODEL",
  "AGENT_MODEL_AUTH_HEADER", "AGENT_MODEL_AUTH_PREFIX", "AGENT_MODEL_USER_SUFFIX",
  "AGENT_MODEL_EXTRA_BODY", "AGENT_MODEL_CONTEXT_WINDOW", "AGENT_MODEL_MAX_TOKENS",
  "AGENT_MODEL_TIMEOUT_MS", "AGENT_MODEL_FIRST_RESPONSE_TIMEOUT_MS", "AGENT_MODEL_SLOW_NOTICE_MS",
  "AGENT_MODEL_RETRY_ENABLED", "AGENT_MODEL_MAX_RETRIES", "AGENT_MODEL_RETRY_BASE_DELAY_MS",
  "AGENT_ANSWER_STREAMING", "AGENT_TOPIC_QUERY_ENABLED", "AGENT_COMPACTION_ENABLED", "AGENT_COMPACTION_RESERVE_TOKENS",
  "AGENT_COMPACTION_KEEP_RECENT_TOKENS",
  "AGENT_SESSION_STORAGE", "AGENT_DEPLOYMENT_REPLICAS",
  "AGENT_DIAGNOSTICS_ENABLED", "AGENT_DIAGNOSTICS_RETENTION_DAYS",
]);
const nodeKeys = ["AGENT_SERVICE_HOST", "AGENT_SERVICE_PORT", "AGENT_DATA_DIR",
  "BACKEND_BASE_URL", "BUSINESS_CONFIGURATION_STORAGE", "AGENT_SCENE_KEY",
  "ASK_METRIC_CONFIG_SM4_KEY_FILE", "ASK_METRIC_CONFIG_SM4_KEY", "AGENT_DIAGNOSTICS_CLEANUP_ENABLED"];

function nacosConfigReader(env: NodeJS.ProcessEnv, request: typeof fetch, signal?: AbortSignal) {
  const enabled = (env.NACOS_CONFIG_ENABLED ?? "false").trim().toLowerCase();
  if (!["true", "false", "1", "0"].includes(enabled)) {
    throw new Error("NACOS_CONFIG_ENABLED 必须为 true/false");
  }
  if (enabled === "false" || enabled === "0") return undefined;
  const group = env.NACOS_CONFIG_GROUP?.trim();
  if (!group) throw new Error("必须填写 NACOS_CONFIG_GROUP");
  const connection = readNacosConnection(env);
  const { servers, namespace, timeout, username } = connection;

  return async (dataId: string): Promise<Record<string, unknown>> => {
    for (const server of servers) {
      signal?.throwIfAborted();
      try {
        const deadline = AbortSignal.timeout(timeout);
        const nodeSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
        const token = username
          ? (await loginNacos(server, connection, request, nodeSignal)).token : "";
        const params = new URLSearchParams({ dataId, groupName: group, namespaceId: namespace });
        if (token) params.set("accessToken", token);
        const options = { signal: nodeSignal, redirect: "error" } satisfies RequestInit;
        let response = await request(`${server}/v3/client/cs/config?${params.toString()}`, options);
        let text = await response.text();
        let envelope: { code?: number; data?: { content?: string } } = {};
        try { envelope = JSON.parse(text) as typeof envelope; } catch { /* 2.x 路由可能返回 HTML */ }
        let content: string;
        // 仅路由不存在时探测 2.x；3.x 配置缺失与权限错误不得触发旧接口回退。
        if (response.status === 404 && envelope.code === undefined) {
          const legacy = new URLSearchParams({ dataId, group });
          if (namespace !== "public") legacy.set("tenant", namespace);
          if (token) legacy.set("accessToken", token);
          response = await request(`${server}/v1/cs/configs?${legacy.toString()}`, options);
          text = await response.text();
          if (!response.ok) throw new Error("配置读取失败");
          content = text;
        } else {
          if (!response.ok || envelope.code !== 0 || typeof envelope.data?.content !== "string") {
            throw new Error("配置读取失败");
          }
          content = envelope.data.content;
        }
        const document: unknown = JSON.parse(content);
        if (!document || typeof document !== "object" || Array.isArray(document)) throw new Error("配置格式错误");
        return document as Record<string, unknown>;
      } catch { /* 只读请求可切换节点，错误不包含地址、令牌或响应内容。 */ }
    }
    throw new Error(`无法从 Nacos 读取有效配置：${dataId}`);
  };
}

/** 仅在未启用 Nacos 时返回 undefined，已启用却找不到密钥时必须中止本轮。 */
export async function readNacosModelCredential(
  env: NodeJS.ProcessEnv, reference: string, signal?: AbortSignal,
): Promise<string | undefined> {
  if (!versionedModelKey.test(reference)) throw new Error("无效的模型密钥引用");
  const readDocument = nacosConfigReader(env, fetch, signal);
  if (!readDocument) return undefined;
  const entries = Object.entries(await readDocument(securityId))
    .filter(([name]) => name.toUpperCase() === reference);
  const value = entries[0]?.[1];
  if (entries.length !== 1 || !isEncryptedConfigValue(value)) {
    throw new Error("Nacos 中的模型密钥配置缺失或无效");
  }
  return value;
}

export async function loadRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch,
): Promise<AgentServiceConfig> {
  const readDocument = nacosConfigReader(env, request);
  if (!readDocument) return loadConfig(env);
  const selected: NodeJS.ProcessEnv = {};
  for (const key of nodeKeys) if (env[key] !== undefined) selected[key] = env[key];
  for (const dataId of [runtimeId, securityId]) {
    const document = await readDocument(dataId);
    const normalized = new Set<string>();
    for (const [rawName, value] of Object.entries(document)) {
      const name = rawName.toUpperCase();
      if (normalized.has(name)) throw new Error(`Nacos 配置字段重复：${name}`);
      normalized.add(name);
      if (dataId === securityId && versionedModelKey.test(name)) {
        // 启动时不展开历史密钥，业务轮次只解密其快照所引用的版本。
        if (!isEncryptedConfigValue(value)) throw new Error("Nacos 模型密钥必须使用 SM4 密文");
        continue;
      }
      const allowed = dataId === securityId ? ["AGENT_MODEL_API_KEY", "AGENT_SESSION_DATABASE_URL"].includes(name) : runtimeKeys.has(name);
      if (!allowed) throw new Error(`Nacos 配置字段不支持：${name}`);
      if (name === "AGENT_MODEL_EXTRA_BODY" && value && typeof value === "object" && !Array.isArray(value)) {
        selected[name] = JSON.stringify(value);
      } else if (["string", "number", "boolean"].includes(typeof value)) {
        selected[name] = String(value);
      } else throw new Error(`Nacos 配置字段类型无效：${name}`);
    }
  }
  if (selected.AGENT_MODEL_API_KEY && !isEncryptedConfigValue(selected.AGENT_MODEL_API_KEY)) {
    throw new Error("Nacos 中 AGENT_MODEL_API_KEY 必须使用 SM4 密文");
  }
  return loadConfig(selected);
}
