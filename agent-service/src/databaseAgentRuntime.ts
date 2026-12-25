import { Type, type Static } from "@earendil-works/pi-ai";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Check } from "typebox/value";
import { BackendApiError, type BackendClient } from "./backendClient.js";
import { BUILTIN_PROMPT, validateInquiryPrompt, type InquiryPrompt } from "./inquiry/promptPreferences.js";
import type { AgentServiceConfig } from "./config.js";
import { readNacosModelCredential, versionedModelKey } from "./nacosConfig.js";
import {
  CONFIG_SM4_KEY_FILE_ENV,
  decryptConfigValue,
  isEncryptedConfigValue,
  loadConfigSm4Key,
} from "./sm4ConfigCrypto.js";

const startupKey = "AGENT_MODEL_API_KEY";
const positive = Type.Integer({ minimum: 1 });
const schema = Type.Object({
  schema_version: Type.Literal(1),
  model: Type.Object({
    baseUrl: Type.String(), name: Type.String(),
    apiKeyEnv: Type.Union([Type.Literal(startupKey), Type.String({ pattern: versionedModelKey.source })]),
    authHeader: Type.String({ pattern: "^[A-Za-z0-9-]+$" }), authPrefix: Type.String(),
    userMessageSuffix: Type.String(), extraBody: Type.Record(Type.String(), Type.Unknown()),
    contextWindow: positive, maxTokens: positive,
  }, { additionalProperties: false }),
  modelRetry: Type.Object({ enabled: Type.Boolean(), maxRetries: positive, baseDelayMs: positive },
    { additionalProperties: false }),
  modelStreamIdleTimeoutMs: positive, modelFirstResponseTimeoutMs: positive,
  answerStreaming: Type.Boolean(), topicQueryEnabled: Type.Boolean(),
  compaction: Type.Object({ enabled: Type.Boolean(), reserveTokens: positive, keepRecentTokens: positive },
    { additionalProperties: false }),
}, { additionalProperties: false });

export type AgentRuntimeDocument = Static<typeof schema>;
export interface AgentRuntimeSnapshot { version_id: string; document: AgentRuntimeDocument; inquiryPrompt?: InquiryPrompt }

// 一个快照只取一次密钥，生命周期跟随当前请求，不把密钥附加到可序列化的配置文档中。
const credentials = new WeakMap<AgentRuntimeDocument, string>();

function unavailableCredential() {
  return new BackendApiError(503, "问数模型密钥不可用，请核对安全配置。", "AGENT_MODEL_CREDENTIAL_UNAVAILABLE");
}

async function bindCredential(document: AgentRuntimeDocument, signal?: AbortSignal) {
  const reference = document.model.apiKeyEnv;
  Object.freeze(document.model);
  Object.freeze(document);
  if (reference === startupKey) return;
  try {
    signal?.throwIfAborted();
    const env = process.env;
    let encrypted = await readNacosModelCredential(env, reference, signal);
    if (encrypted === undefined) {
      const keyFile = env[CONFIG_SM4_KEY_FILE_ENV]?.trim();
      const directory = env.ASK_METRIC_AGENT_CREDENTIAL_DIR?.trim() ||
        (keyFile && join(dirname(keyFile), "agent-model-credentials"));
      if (!directory) throw unavailableCredential();
      encrypted = (await readFile(join(directory, `${reference}.key`), { encoding: "utf8", signal })).trim();
    }
    signal?.throwIfAborted();
    if (!isEncryptedConfigValue(encrypted)) throw unavailableCredential();
    const secret = decryptConfigValue(encrypted, loadConfigSm4Key(env));
    if (!secret.trim() || /[\r\n]/u.test(secret)) throw unavailableCredential();
    credentials.set(document, secret);
  } catch {
    signal?.throwIfAborted();
    // 文件名、连接参数与解密异常都不应进入接口响应或日志。
    throw unavailableCredential();
  }
}

export function validateAgentRuntime(document: unknown): AgentRuntimeDocument {
  if (!Check(schema, document) || document.model.maxTokens >= document.model.contextWindow ||
    /[\r\n]/u.test(document.model.authPrefix) ||
    (document.compaction.enabled && document.compaction.reserveTokens + document.compaction.keepRecentTokens >= document.model.contextWindow))
    throw new BackendApiError(503, "Agent 运行配置无效", "AGENT_RUNTIME_INVALID");
  // 接口只传非敏感参数；嵌套扩展参数也不能夹带凭据。
  const encoded = JSON.stringify(document.model.extraBody);
  if (/"(?:accesskey|access_key|api_key|apikey|authorization)"\s*:/iu.test(encoded))
    throw new BackendApiError(503, "Agent 扩展参数含凭据字段", "AGENT_RUNTIME_INVALID");
  return structuredClone(document);
}

export async function databaseAgentRuntimeSnapshot(backend: BackendClient, versionId?: string, signal?: AbortSignal, promptVersion?: string): Promise<AgentRuntimeSnapshot> {
  const value = await backend.agentRuntimeSnapshot(versionId, {signal}, promptVersion);
  if (!value || typeof value !== "object" || !("version_id" in value) ||
    typeof value.version_id !== "string" || !value.version_id || (versionId && value.version_id !== versionId) || !("document" in value))
    throw new BackendApiError(503, "Agent 运行配置响应无效", "AGENT_RUNTIME_INVALID");
  const document = validateAgentRuntime(value.document);
  // 滚动升级期间旧后端只有内置规范。绑定了已发布版本的操作不可降级。
  const legacy = !("inquiry_prompt" in value) &&
    (promptVersion === "current" || promptVersion === BUILTIN_PROMPT);
  const inquiryPrompt = promptVersion && !legacy ? validateInquiryPrompt(
    "inquiry_prompt" in value ? value.inquiry_prompt : undefined, promptVersion,
  ) : undefined;
  await bindCredential(document, signal);
  return { version_id: value.version_id, document, ...(inquiryPrompt ? { inquiryPrompt } : {}) };
}

/** 旧引用仍使用启动密钥，动态引用丢失绑定时不可把启动凭据发到另一个模型网关。 */
export function materializeAgentRuntime(base: AgentServiceConfig, document: AgentRuntimeDocument): AgentServiceConfig {
  const { apiKeyEnv, ...parameters } = document.model;
  const apiKey = apiKeyEnv === startupKey ? base.model.apiKey : credentials.get(document);
  if (apiKey === undefined) throw unavailableCredential();
  const model = { ...parameters, apiKey };
  Object.defineProperty(model, "apiKey", { enumerable: false, writable: false });
  return { ...base, ...document, model };
}

/** 受控导入时从实际生效配置提取；不调用它作为运行时默认值。 */
export function agentRuntimeImportDocument(config: AgentServiceConfig): AgentRuntimeDocument {
  const { apiKey: _secret, ...model } = config.model;
  void _secret;
  return validateAgentRuntime({ schema_version: 1, model: { ...model, apiKeyEnv: "AGENT_MODEL_API_KEY" },
    modelRetry: config.modelRetry, modelStreamIdleTimeoutMs: config.modelStreamIdleTimeoutMs,
    modelFirstResponseTimeoutMs: config.modelFirstResponseTimeoutMs,
    answerStreaming: config.answerStreaming ?? false, topicQueryEnabled: config.topicQueryEnabled ?? false,
    compaction: config.compaction });
}
