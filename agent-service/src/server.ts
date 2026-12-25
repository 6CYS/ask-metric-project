/**
 * 服务入口：加载运行配置（敏感项支持 SM4 密文），初始化原生会话宿主与 HTTP 路由。
 * 会话/上下文/压缩/执行状态全部归 pi 原生能力，本服务只做鉴权、接线与投影。
 */
import { loadBusinessSkills, createBusinessSkillReadTool } from "./businessSkills.js";
import { serve } from "@hono/node-server";
import { loadRuntimeConfig } from "./nacosConfig.js";
import { createNacosRegistration } from "./nacosRegistration.js";
import { createAskMetricModels } from "./models.js";
import { HarnessHost } from "./harnessHost.js";
import { acquireWriterLock, NativeSessionStore } from "./nativeSessions.js";
import { DatabaseSessionStore } from "./databaseSessions.js";
import { mysqlSessionDatabase } from "./sessionDatabase.js";
import { createAskMetricTools } from "./tools/index.js";
import { createApp } from "./routes.js";
import { createSessionEvaluationClient } from "./evaluation/sessionClient.js";
import { DatabaseEvaluationStore } from "./evaluation/databaseStore.js";
import { EvaluationStore } from "./evaluation/store.js";
import { judgeEvaluationTurn } from "./evaluation/judge.js";
import { EvaluationService } from "./evaluation/service.js";
import { BusinessSkillStore } from "./businessSkillStore.js";
import { databaseBusinessSkillSnapshot } from "./databaseBusinessSkills.js";
import { databaseAgentRuntimeSnapshot, materializeAgentRuntime } from "./databaseAgentRuntime.js";
import { BackendApiError, BackendClient } from "./backendClient.js";
import { startDiagnosticCleanup } from "./diagnosticCleanup.js";

async function main(): Promise<void> {
  const config = await loadRuntimeConfig();
  const nacos = createNacosRegistration(config.port, (signal) => ready(signal));
  // 单数据根单写实例：多副本共写 JSONL 会破坏原生存储，直接拒绝启动
  const sharedSessions = config.sessionStorage?.mode === "database";
  const releaseLock = sharedSessions ? () => {} : acquireWriterLock(config.dataDir);
  const store = sharedSessions
    ? new DatabaseSessionStore(config.dataDir, mysqlSessionDatabase(config.sessionStorage!.databaseUrl))
    : new NativeSessionStore(config.dataDir);
  if (store.cluster) {
    try { await store.cluster.ready(); }
    catch (error) {
      await store.close();
      if (error instanceof Error && error.message.startsWith("检测到本机会话历史")) throw error;
      throw new Error("共享会话数据库不可用或尚未完成迁移，拒绝启动", {cause: error});
    }
  }
  const databaseSkills = config.businessConfigurationStorage === "database";
  let skillStore: BusinessSkillStore | undefined;
  const skills = [] as Awaited<ReturnType<typeof loadBusinessSkills>>;
  if (!databaseSkills) {
    try {
      skills.push(...await loadBusinessSkills());
      skillStore = new BusinessSkillStore(config.dataDir, skills);
    } catch {
      console.error("业务 Skill 配置不可用，管理与历史访问保留，新的问数需先修复配置");
    }
  }
  const host = new HarnessHost(
    config,
    (authorize, runtime = config) => createAskMetricModels(runtime, authorize),
    store,
    [...createAskMetricTools({ topicsEnabled: databaseSkills || (config.topicQueryEnabled ?? false) }), createBusinessSkillReadTool(skills)],
    databaseSkills ? { getSkillSnapshot: databaseBusinessSkillSnapshot,
      getRuntimeSnapshot: (backend, version, prompt) =>
        databaseAgentRuntimeSnapshot(backend, version, undefined, prompt) }
      : { getSkills: () => {
        if (!skillStore) throw new BackendApiError(503, "业务 Skill 配置不可用，请联系管理员修复", "SKILL_CONFIG_UNAVAILABLE");
        return skillStore.snapshot();
      } },
  );
  // 复用同一组会话路由和鉴权；内部请求不绕开当前账号权限，也不另建 Agent。
  const evaluationClient = createSessionEvaluationClient((path, init, versions) => Promise.resolve(
    app.fetch(new Request(new URL(path, "http://evaluation.internal"), init), {
      evaluationRequest: true,
      ...(versions ? { evaluationConfigurationVersions: versions } : {}),
    }),
  ));
  let evaluations: EvaluationService | undefined;
  let databaseEvaluations: DatabaseEvaluationStore | undefined;
  try {
    const evaluationStore = store.cluster ? new DatabaseEvaluationStore(store.cluster.database) : new EvaluationStore(config.dataDir);
    if (evaluationStore instanceof DatabaseEvaluationStore) {
      await evaluationStore.ready();
      databaseEvaluations = evaluationStore;
    }
    evaluations = new EvaluationService(evaluationStore, evaluationClient, config, {
      judge: judgeEvaluationTurn,
      ...(databaseSkills
        ? {
            configuration: async (token) => {
              const backend = new BackendClient(
                config.backendBaseUrl,
                token,
                config.backendTimeoutMs,
              );
              const [runtime, skills] = await Promise.all([
                databaseAgentRuntimeSnapshot(backend, undefined, undefined, "current"),
                databaseBusinessSkillSnapshot(backend),
              ]);
              return {
                config: materializeAgentRuntime(config, runtime.document),
                versions: {
                  agentRuntimeVersion: runtime.version_id,
                  businessSkillVersion: skills.version_id,
                  ...(runtime.inquiryPrompt
                    ? { inquiryPromptVersion: runtime.inquiryPrompt.version_id }
                    : {}),
                },
              };
            },
          }
        : {}),
    });
  } catch {
    // 独立维护模块不可用时保留现有问数服务，测评接口明确返回不可用。
    console.error("测评存储初始化失败，测评接口暂不可用");
  }
  const ready = async (signal = AbortSignal.timeout(config.backendTimeoutMs)) => {
    await store.cluster?.ready();
    if (sharedSessions && (!evaluations || !databaseEvaluations)) return false;
    await databaseEvaluations?.ready();
    const response = await fetch(`${config.backendBaseUrl.replace(/\/+$/, "")}/health/ready`, {
      signal,
    });
    return response.ok;
  };
  const app = createApp(config, host, store, evaluations, skillStore, ready);
  const stopDiagnosticCleanup = store.cluster && config.diagnosticsCleanupEnabled
    ? startDiagnosticCleanup(store.cluster.database) : undefined;

  const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    console.log(`ask-metric-agent-service listening on ${info.address}:${info.port}`);
    nacos?.start();
  });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    stopDiagnosticCleanup?.();
    const deregistration = nacos?.stop();
    const evaluationShutdown = evaluations?.shutdown().catch(() => {
      console.warn(sharedSessions ? "测评任务未能在停机前完全结束，需确认停止，不会自动重跑" : "测评任务未能在停机前完全结束，下次启动将标记为中断");
    });
    const close = async () => {
      await deregistration;
      await evaluationShutdown;
      // 正确关闭：停止接纳并关闭原生句柄，不删除任何历史
      await host.close();
      await store.close();
      releaseLock();
      process.exit(0);
    };
    server.close(() => {
      void close().catch(() => {
        console.error("Agent 停机清理失败");
        process.exit(1);
      });
    });
    setTimeout(() => process.exit(0), nacos?.shutdownTimeoutMs ?? 3000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main().catch((error: unknown) => {
  // 启动配置错误只输出受控提示，避免原生错误对象带请求、凭据或响应。
  console.error(error instanceof Error ? error.message : "Agent 启动失败");
  process.exitCode = 1;
});
