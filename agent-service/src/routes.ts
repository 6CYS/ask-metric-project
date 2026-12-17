/**
 * HTTP 路由（协议 V3）：会话管理与提问的 SSE 事件流。
 * 鉴权采用与前端一致的 Bearer，每次请求经后端 /api/v1/auth/me 校验，不缓存身份。
 * 页面状态是原生与业务状态的派生投影，本地不保存权威运行状态。
 */
import {partialDelivery, type ToolReceipt} from "./partialDelivery.js";
import { BACKGROUND_CONTEXT, operationResult } from "@earendil-works/pi-agent-core";
import { Hono } from "hono";
import { hasModule } from "./moduleAccess.js";
import { streamSSE } from "hono/streaming";
import { BackendClient, BackendApiError, type BackendUser } from "./backendClient.js";
import type { ModelWaitPhase } from "./models.js";
import type { AgentServiceConfig } from "./config.js";
import { HarnessHost, type HostedSession, type PromptInput } from "./harnessHost.js";
import { getLegacySession, listLegacySessions, projectLegacyMessages } from "./legacySessions.js";
import type { NativeSessionStore } from "./nativeSessions.js";
import { NativeSemanticTaskStore } from "./semantic-task/store.js";
import { normalizeAnswerInput, type ClickAnswerInput } from "./semantic-task/questions.js";
import { projectEntries, projectSnapshot, projectWatchEvent, projectBusinessTasks, projectQuestionStates, projectedModelFailure, type ProjectedMessage } from "./sessionProjection.js";
import {AnswerStreamProjector} from "./answerStream.js";
import { createInquiryReportPreview } from "./inquiry/reportTool.js";
import { receiptDelivery } from "./runtime/delivery.js";
import {historySources, verifyReceiptIdentity, resolveHistoryOrganizationScopes, type HistoryQuestionReader, type HistorySelections} from "./historySources.js";
import {isCalendarDate} from "./tools/shared.js";
import { createEvaluationRoutes } from "./evaluation/routes.js";
import type { EvaluationService } from "./evaluation/service.js";
import { createBusinessSkillRoutes } from "./businessSkillRoutes.js";
import type { BusinessSkillStore } from "./businessSkillStore.js";
import { SessionCoordinationError } from "./databaseSessionStorage.js";
import { createQueryLogRoutes, createQueryLogReader } from "./queryLogs.js";
import type { ConfigurationVersions } from "./configurationVersions.js";
import { createModelDiagnosticRoutes } from "./modelDiagnostics.js";
import { createDiagnosticRoutes } from "./diagnosticRoutes.js";
import {observeRoundExecution, type RoundExecution, type RoundExecutionSnapshot} from "./roundExecution.js";
import {isAnswerDeliveryTool} from "./executionPresentation.js";

type Variables = { user: BackendUser; token: string; startedAt: number; receivedAt: number; authMs: number };

// 仅供同进程测评调用，文件配置没有版本快照。请求头和请求体均不能设置此标识。
type RouteEnvironment = {
  Variables: Variables;
  Bindings: { evaluationRequest?: boolean; evaluationConfigurationVersions?: ConfigurationVersions };
};

const MESSAGE_MAX_LENGTH = 4000;

type HistoryBackend = Pick<BackendClient, "getTask" | "resolveBusinessField">;

/** 同一 Agent 的日志详情和全文检索共享名额，不让多轮、多个会话的并发相乘。 */
function limitLogReads(max: number) {
  let available = max;
  const waiting: Array<() => void> = [];
  return async function run<T>(read: () => Promise<T>): Promise<T> {
    if (available > 0) available--;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      return await read();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else available++;
    }
  };
}

async function storedOperationResults(hosted: HostedSession) {
  const results = await hosted.session.scanValues(operationResult(""), BACKGROUND_CONTEXT);
  return results.map(record => record.value);
}

export function createApp(
  config: AgentServiceConfig,
  host: HarnessHost,
  store: NativeSessionStore,
  evaluations?: EvaluationService,
  skills?: BusinessSkillStore,
  readiness: () => Promise<boolean> = () => Promise.resolve(true),
): Hono<RouteEnvironment> {
  const app = new Hono<RouteEnvironment>();

  app.onError((error, c) => {
    // 配置快照在接纳提问时读取；缺失属于业务未就绪，不能被统一包装为未知 500。
    if (error instanceof BackendApiError && error.status === 503 &&
      ["CONFIG_NOT_INITIALIZED", "SKILL_CONFIG_UNAVAILABLE"].includes(error.code ?? ""))
      return c.json({ code: error.code, detail: "问数配置尚未就绪，请联系管理员补齐配置。" }, 503);
    if (error instanceof HistoryAuthorizationError) return c.json({code: error.code, detail: error.message}, error.status);
    if (error instanceof SessionCoordinationError) return c.json({ code: error.code, detail: error.message },
      error.code === "SESSION_NOT_FOUND" ? 404 : error.code === "SESSION_BUSY" ? 409 : 503);
    return c.json({detail: "会话服务暂时不可用"}, 500);
  });

  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/health/ready", async (c) => {
    try {
      if (await readiness()) return c.json({ status: "ready" });
    } catch { /* 探针不输出连接错误和敏感内部信息。 */ }
    return c.json({ status: "unavailable" }, 503);
  });

  // 除健康检查外均要求有效 Bearer；身份以后端当次校验为准，不使用短期缓存
  app.use("*", async (c, next) => {
    c.set("startedAt", performance.now());
    c.set("receivedAt", Date.now());
    const header = c.req.header("Authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) {
      return c.json({ detail: "未提供访问令牌" }, 401);
    }
    const client = new BackendClient(config.backendBaseUrl, token, config.backendTimeoutMs);
    try {
      const user = await client.getMe();
      c.set("authMs", Math.round(performance.now() - c.get("startedAt")));
      c.set("user", user);
      c.set("token", token);
      return next();
    } catch (error) {
      if (error instanceof BackendApiError && (error.status === 401 || error.status === 403)) {
        return c.json({ detail: "访问令牌无效或已过期" }, 401);
      }
      return c.json({ detail: "身份校验服务暂不可用" }, 503);
    }
  });

  app.route("/model-diagnostics", createModelDiagnosticRoutes(config));
  if (skills || config.businessConfigurationStorage === "database")
    app.route("/skills", createBusinessSkillRoutes(skills, config, backend => host.inquiryToolCatalog(backend)));
  app.use("/sessions/*", async (c, next) => {
    const id = c.req.path.split("/")[2];
    if (!id) return next();
    const release = host.retain(id);
    try { await next(); }
    finally { release(); await host.releaseIdle(id); }
  });

  const logRead = limitLogReads(8);
  const redactLog = (messages: ProjectedMessage[], token: string, reader?: NativeSemanticTaskStore) => {
    const backend = new BackendClient(config.backendBaseUrl, token, config.backendTimeoutMs);
    const authorize = createHistoryAuthorizer({
      getTask: id => logRead(() => backend.getTask(id)),
      resolveBusinessField: (field, codes) => logRead(() => backend.resolveBusinessField(field, codes)),
    }, reader);
    return redactInaccessibleHistory(messages, authorize);
  };
  const readLog = createQueryLogReader(config, host, store, redactLog, legacyMessagesWithVerifiableAnswers);
  app.use("/evaluations/*", async (c, next) => {
    if (!hasModule(c.get("user"), "evaluations"))
      return c.json({ detail: "未获得测评中心权限" }, 403);
    await next();
  });
  if (evaluations) app.route("/evaluations", createEvaluationRoutes(evaluations, readLog));
  else app.all("/evaluations/*", c => c.json({code: "EVALUATION_UNAVAILABLE", detail: "测评存储暂不可用，请联系管理员检查"}, 503));

  app.route("/query-logs/diagnostics", createDiagnosticRoutes(host, store, readLog));
  app.route("/query-logs", createQueryLogRoutes(config, host, store, redactLog, legacyMessagesWithVerifiableAnswers, evaluations));

  app.post("/sessions", async (c) => {
    const user = c.get("user");
    const hosted = await host.createSession(user);
    await hosted.harness.setName("问数会话", BACKGROUND_CONTEXT);
    await host.releaseIdle(hosted.sessionId);
    return c.json({ session_id: hosted.sessionId, title: "问数会话", created_at: hosted.createdAt }, 201);
  });

  app.get("/sessions", async (c) => {
    const user = c.get("user");
    // 状态核对不打开历史会话、不恢复执行，也不逐个查询标题。
    if (c.req.query("view") === "active") {
      const active = await host.activeSessions(user.id);
      const excluded = new Set(active.length ? await evaluations?.listSessionIds(user.id) : []);
      c.header("Cache-Control", "no-store");
      return c.json({ active: active.filter(item => !excluded.has(item.session_id)) });
    }
    const items: Array<Record<string, unknown>> = [];
    let evaluationSessions = new Set<string>();
    try {
      evaluationSessions = new Set(await evaluations?.listSessionIds(user.id) ?? []);
    } catch {
      // 测评索引异常不能阻断原会话；列表仍由原生仓库和当前账号权限控制。
      console.warn("测评会话索引不可读取，暂按原生会话列表展示");
    }
    for (const metadata of await store.list(user.id)) {
      if (evaluationSessions.has(metadata.id)) continue;
      // 标题存在原生会话 name 里；未打开的会话临时读取后即释放，不因浏览列表常驻内存。
      // 运行状态只可能来自本宿主已打开的会话
      const title = store.cluster ? await host.sessionTitle(user.id, metadata)
        : await host.sessionTitle(user.id, metadata).catch(() => undefined);
      items.push({
        session_id: metadata.id,
        title: title ?? "问数会话",
        created_at: metadata.createdAt,
        last_active_at: metadata.modifiedAt,
        running: store.cluster ? await store.cluster.running(user.id, metadata.id) : await host.isRunning(metadata.id),
        ...(await host.readOnlyReason(metadata.id) ? {legacy: true, read_only_reason: await host.readOnlyReason(metadata.id)} : {}),
      });
    }
    // 旧 JSON 会话以只读形式并入列表，标记 legacy 供前端区分
    for (const legacy of store.cluster ? await store.cluster.listLegacy(user.id) : listLegacySessions(config.dataDir, user.id)) {
      items.push({
        session_id: legacy.id,
        title: legacy.title,
        created_at: legacy.createdAt,
        last_active_at: legacy.lastActiveAt,
        running: false,
        legacy: true,
      });
    }
    // 历史列表与卡片创建时间一致，不因追问、改名或文件修改时间变化而重排。
    items.sort(
      (a, b) =>
        (Number(b.created_at) || 0) - (Number(a.created_at) || 0) ||
        String(a.session_id).localeCompare(String(b.session_id)),
    );
    return c.json({ items });
  });

  app.get("/sessions/:id", async (c) => {
    const user = c.get("user");
    const hosted = await host.viewSession(user, c.req.param("id"), c.req.query("resume") !== "false");
    if (!hosted) {
      // 旧会话只读回退：不续跑、不可提问
      const legacy = store.cluster ? await store.cluster.getLegacy(user.id, c.req.param("id")) : getLegacySession(config.dataDir, user.id, c.req.param("id"));
      if (!legacy) return c.json({ detail: "会话不存在" }, 404);
      const messages = await redactInaccessibleHistory(legacyMessagesWithVerifiableAnswers(projectLegacyMessages(legacy)), createHistoryAuthorizer(new BackendClient(config.backendBaseUrl, c.get("token"), config.backendTimeoutMs)));
      return c.json({
        session_id: legacy.id,
        title: legacy.title,
        created_at: legacy.createdAt,
        running: false,
        answer_stream: null,
        legacy: true,
        messages,
        question_states: [],
      });
    }
    try {
    const entries = await hosted.lane.findEntries({ order: "oldestFirst" }, BACKGROUND_CONTEXT);
    const messages = await redactInaccessibleHistory(projectEntries(entries, await storedOperationResults(hosted)), createHistoryAuthorizer(
      new BackendClient(config.backendBaseUrl, c.get("token"), config.backendTimeoutMs), new NativeSemanticTaskStore(hosted.session)));
    const info = await hosted.lane.inspectExecution(BACKGROUND_CONTEXT);
    // 重启后存在未完成 operation 时，借本次已认证请求重新授权恢复
    if (c.req.query("resume") !== "false" && !hosted.readOnlyReason && hosted.open.length > 0) {
      const backend = new BackendClient(config.backendBaseUrl, c.get("token"), config.backendTimeoutMs);
      void host.resumeOpenOperations(hosted, { actor: user, backend }).catch((error: unknown) => {
        console.error(`会话 ${hosted.sessionId} 恢复未完成操作失败:`, error instanceof Error ? error.message : error);
      });
    }
    const title = await hosted.session.getName(BACKGROUND_CONTEXT);
    const executions = await host.requestExecutions(hosted);
    const operationId = hosted.readOnlyReason ? null : info.current?.id ?? null;
    return c.json({
      session_id: hosted.sessionId,
      title: title ?? "问数会话",
      created_at: hosted.createdAt,
      running: !hosted.readOnlyReason && Boolean(info.current),
      operation_id: operationId,
      answer_stream: answerStreamIdentity(hosted, info.current?.id, true),
      model_wait: activeModelWait(hosted, info.current?.id),
      ...(hosted.readOnlyReason ? {legacy: true, read_only_reason: hosted.readOnlyReason} : {}),
      messages: snapshotMessages(messages, executions, operationId),
      executions,
      question_states: await projectQuestionStates(messages, new NativeSemanticTaskStore(hosted.session)),
    });
    } finally { await host.releaseView(hosted); }
  });

  app.patch("/sessions/:id", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const title = body && typeof body === "object" && "title" in body
      && typeof body.title === "string" ? body.title.trim() : "";
    if (!title || title.length > 255) {
      return c.json({ detail: "会话名称不能为空，且不能超过255个字符" }, 400);
    }
    const hosted = await host.openSession(c.get("user"), c.req.param("id"));
    if (!hosted) return c.json({ detail: "会话不存在" }, 404);
    if (hosted.readOnlyReason) return c.json({ detail: "旧格式会话仅支持查看" }, 409);
    // 名称只写入原生会话元数据，不改写提问、分析上下文或历史正文。
    await hosted.harness.setName(title, BACKGROUND_CONTEXT);
    return c.json({ session_id: hosted.sessionId, title });
  });

  app.delete("/sessions/:id", async (c) => {
    const deleted = await host.deleteSession(c.get("user"), c.req.param("id"));
    if (deleted === "missing") {
      if (store.cluster && await store.cluster.deleteLegacy(c.get("user").id, c.req.param("id"))) return c.body(null, 204);
      return c.json({ detail: "会话不存在" }, 404);
    }
    if (deleted === "busy") {
      return c.json({ detail: "会话正在处理提问，请先停止后再删除" }, 409);
    }
    return c.body(null, 204);
  });

  /** 显式停止：原生取消指定 operation；业务任务取消由工具层按 created/mutated 处理 */
  app.post("/sessions/:id/cancel", async (c) => {
    const user = c.get("user");
    const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
    const operationId = typeof body.operation_id === "string" ? body.operation_id : "";
    const requestId = typeof body.request_id === "string" ? body.request_id.trim() : "";
    if (!!operationId === !!requestId || requestId.length > 128 || operationId.length > 128) return c.json({detail: "请指定唯一的 operation_id 或 request_id"}, 400);
    if (store.cluster) {
      if (!await store.cluster.cancel(user.id, c.req.param("id"), requestId ? "request" : "operation", requestId || operationId))
        return c.json({ detail: "会话不存在" }, 404);
      await store.cluster.drainCancellations(c.req.param("id"));
      const state = await store.cluster.state(user.id, c.req.param("id"));
      if (state?.current_operation_id && Number(state.lease_until_ms) <= await store.cluster.database.now()) {
        const recovering = await host.viewSession(user, c.req.param("id"));
        if (recovering) void host.resumeOpenOperations(recovering, {
          actor: user, backend: new BackendClient(config.backendBaseUrl, c.get("token"), config.backendTimeoutMs),
        }).catch(() => { console.warn("停止请求已保留，等待会话恢复后处理"); });
      }
      return c.body(null, 202);
    }
    const hosted = await host.openSession(user, c.req.param("id"));
    if (!hosted) return c.json({ detail: "会话不存在" }, 404);
    if (requestId) await host.cancelRequest(hosted, requestId);
    else await host.abort(hosted, operationId);
    return c.body(null, 204);
  });

  /** 断线重连的只读观察流：快照 + 实时事件直至活动操作结束；不接纳新输入 */
  app.get("/sessions/:id/stream", async (c) => {
    const user = c.get("user");
    const hosted = await host.viewSession(user, c.req.param("id"));
    if (!hosted) return c.json({ detail: "会话不存在" }, 404);
    const sessionId = hosted.sessionId;
    const backend = new BackendClient(config.backendBaseUrl, c.get("token"), config.backendTimeoutMs);
    let historyView = hosted;
    // 跨节点观察是不可变快照；后续事件的题目绑定必须从同批最新快照读取。
    const questionReader: HistoryQuestionReader = {
      conversationId: () => new NativeSemanticTaskStore(historyView.session).conversationId(),
      question: (id, version) => new NativeSemanticTaskStore(historyView.session).question(id, version),
    };
    const authorize = createHistoryAuthorizer(backend, questionReader);
    // 数据库模式的启动配置是占位值。是否生成正文由本轮冻结的 answerStream.mode 决定。
    const answerStreaming = c.req.header("X-Agent-Answer-Streaming") === "v1";
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      const release = host.retain(sessionId);
      try {
      let observedOperationId: string | undefined;
      const send = authorizedSender(authorize, async (type, data) => stream.writeSSE({
        event: type,
        data: JSON.stringify({protocol_version: 3, session_id: sessionId, ...data,
          ...(type === "run_terminal" && observedOperationId ? {operation_id: observedOperationId} : {})}),
      }), messages => projectQuestionStates(messages, new NativeSemanticTaskStore(historyView.session)),
        () => host.requestExecutions(historyView));
      if (store.cluster) {
        try {
          if (!hosted.observer && hosted.open.length) void host.resumeOpenOperations(hosted, {actor: user, backend})
            .catch(() => { console.warn("共享会话恢复未完成，请重新打开会话重试"); });
          // 重连从本轮完整日志重放；正式历史快照和原有权限投影仍是最终依据。
          const info = await hosted.lane.inspectExecution(BACKGROUND_CONTEXT);
          const operation = info.current?.id;
          observedOperationId = operation;
          const messages = projectEntries(await hosted.lane.findEntries({order: "oldestFirst"}, BACKGROUND_CONTEXT), await storedOperationResults(hosted));
          await send("snapshot", { messages, running: Boolean(operation), operation_id: operation ?? null, answer_stream: null });
          if (!operation) {
            await send("run_terminal", { run_status: "idle", answer_status: "idle", business_tasks: projectBusinessTasks(messages) });
            return;
          }
          let cursor = 0, terminal = false, lastHeartbeat = performance.now();
          while (!stream.aborted && !terminal) {
            const events = await store.cluster.events(user.id, sessionId, operation, cursor);
            const current = events.length ? await host.viewSession(user, sessionId, false) : undefined;
            if (events.length && !current) throw new SessionCoordinationError("SESSION_NOT_FOUND", "会话不存在");
            if (current) historyView = current;
            try {
            const needsEntries = events.some(event => event.type === "message_done" ||
              event.type === "snapshot" || (answerStreaming && event.type === "answer_delta"));
            const evidence = current && needsEntries ? projectEntries(await current.lane.findEntries({order: "oldestFirst"}, BACKGROUND_CONTEXT), await storedOperationResults(current)) : [];
            const execution = current ? await current.lane.inspectExecution(BACKGROUND_CONTEXT) : undefined;
            // 先核对证据所属操作再发送；下一轮即使已经结束，也不能替旧事件提供授权依据。
            if (execution && (execution.current?.id ?? execution.lastOperationId) !== operation) {
              await send("error", {code: "SESSION_OPERATION_CHANGED", message: "会话已开始新的提问，请重新打开以查看最新进度。"});
              break;
            }
            // 日志读取跨越了授权时点。只在这批事件内复用核验，目标声明仍按当前操作关联。
            if (events.length) send.beginBatch();
            for (const event of events) {
              let bodySources: ProjectedMessage[] | undefined;
              cursor = event.seq;
              if (event.type === "accepted") continue;
              if (["answer_delta", "answer_reset"].includes(event.type) && !answerStreaming) continue;
              if (["answer_delta", "message_done"].includes(event.type)) {
                // 渲染文本在原节点发布时合法，不代表当前重连身份仍有权查看其依据。
                // 一批事件共用原子读视图，避免每个文字片段都重新加载整份历史。
                // 旧回合由快照逐轮脱敏；本轮及其明确引用单独核验，避免旧失权记录误拦新问题。
                bodySources = evidence.slice(currentTurnStart(evidence));
              }
              // 共享日志已是写入端投影，可能只有明细入口。用当前操作的原始回执重建终态。
              const data = event.type === "snapshot" ? {...event.data, messages: evidence} : event.data;
              await send(event.type, data, bodySources);
              if (event.type === "run_terminal") { terminal = true; break; }
            }
            } finally {
              historyView = hosted;
              if (current) await host.releaseView(current);
            }
            if (terminal) break;
            const state = await store.cluster.state(user.id, sessionId);
            if (!state) throw new SessionCoordinationError("SESSION_NOT_FOUND", "会话不存在");
            if (state.current_operation_id && state.current_operation_id !== operation) {
              await send("error", {code: "SESSION_OPERATION_CHANGED", message: "会话已开始新的提问，请重新打开以查看最新进度。"});
              break;
            }
            if (!state.current_operation_id || Number(state.lease_until_ms) <= await store.cluster.database.now()) {
              // 日志终态可能尚未来得及发送；重新读取持久化结果，不能永久等待死节点。
              if (!state.current_operation_id) {
                const latest = await host.viewSession(user, sessionId);
                if (!latest) throw new SessionCoordinationError("SESSION_NOT_FOUND", "会话不存在");
                try {
                historyView = latest;
                const finalMessages = projectEntries(await latest.lane.findEntries({order: "oldestFirst"}, BACKGROUND_CONTEXT), await storedOperationResults(latest));
                const result = await latest.session.getValue(operationResult(operation), BACKGROUND_CONTEXT);
                const state = await latest.lane.inspectExecution(BACKGROUND_CONTEXT);
                if ((state.current?.id ?? state.lastOperationId) !== operation) {
                  await send("error", {code: "SESSION_OPERATION_CHANGED", message: "会话已开始新的提问，请重新打开以查看最新进度。"});
                  return;
                }
                await send("snapshot", {messages: finalMessages, running: false, operation_id: null, answer_stream: null});
                await send("run_terminal", {run_status: result?.value.status ?? "unknown", answer_status: terminalAnswerStatus(result?.value.status), business_tasks: projectBusinessTasks(finalMessages),
                  ...(result?.value.status === "failed" ? projectedModelFailure(finalMessages) : {})});
                } finally { historyView = hosted; await host.releaseView(latest); }
              } else await send("error", {code: "SESSION_RECOVERY_REQUIRED", message: "执行节点已离线，请重新打开会话以恢复未完成操作。"});
              break;
            }
            if (performance.now() - lastHeartbeat > 15_000) {
              await send("progress", {execution: hosted.activeRequest?.execution?.snapshot()});
              lastHeartbeat = performance.now();
            }
            await new Promise(resolve => setTimeout(resolve, 250));
          }
        } catch (error) {
          const code = error instanceof HistoryAuthorizationError || error instanceof SessionCoordinationError ? error.code : "SESSION_STREAM_UNAVAILABLE";
          const message = error instanceof HistoryAuthorizationError ? error.message : "共享会话进度暂时无法读取，请重新打开会话。";
          await stream.writeSSE({event: "error", data: JSON.stringify({protocol_version: 3, session_id: sessionId, code, message})});
        } finally { await host.releaseView(hosted); }
        return;
      }
      if (hosted.readOnlyReason) {
        const messages = projectEntries(await hosted.lane.findEntries({order: "oldestFirst"}, BACKGROUND_CONTEXT), await storedOperationResults(hosted));
        await send("snapshot", {messages, running: false, operation_id: null, answer_stream: null, legacy: true, read_only_reason: hosted.readOnlyReason});
        await send("run_terminal", {run_status: "idle", answer_status: "idle", business_tasks: projectBusinessTasks(messages)});
        return;
      }
      const previewReport = createInquiryReportPreview(send.denyPreview);
      const projector = new AnswerStreamProjector((type, data) => {
        if (!stream.aborted) void send(type, data).catch(() => {});
      }, (body, signal, automaticCharts, form) => {
        const activeRequest = hosted.activeRequest;
        if (!activeRequest || activeRequest.operationId !== observedOperationId) return Promise.resolve(undefined);
        // 只借用本轮证据，重连的读取权限由本次认证身份与客户端重新核验。
        return previewReport(body, { ...activeRequest, actor: user, backend }, signal, automaticCharts, form);
      }, (type, data) => {
        if (!stream.aborted) void send(type, data, undefined, () => {
          const current = activeAnswerStream(hosted, observedOperationId);
          return !stream.aborted && current?.callSeq === data.call_seq && current.mode !== "none"
            ? hosted.activeRequest?.execution : undefined;
        }).catch(() => {});
      });
      let watch = await host.watch(hosted);
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const onModelWait = (operationId: string, phase: ModelWaitPhase | null) => {
        if (!stream.aborted && operationId === observedOperationId)
          void send("model_wait", { phase }).catch(() => {});
      };
      const onExecution = (operationId: string, execution: RoundExecutionSnapshot) => {
        if (!stream.aborted && operationId === observedOperationId)
          void send("execution", {execution}).catch(() => {});
      };
      const closeObservation = () => {
        hosted.modelWaitObservers?.delete(onModelWait);
        hosted.executionObservers?.delete(onExecution);
        projector.close();
        clearInterval(heartbeat);
        watch.unsubscribe();
      };
      stream.onAbort(closeObservation);
      try {
        if (!watch.snapshot.operation) {
          // GET 可能已经推进到原生终态，但升级提示仍在持久化；完成后重新取原子快照。
          await host.resumeOpenOperations(hosted, { actor: user, backend });
          watch.unsubscribe();
          watch = await host.watch(hosted);
        }
        const active = watch.snapshot.operation;
        observedOperationId = active?.id;
        const snapshot = projectSnapshot(watch.snapshot, await storedOperationResults(hosted));
        // 在快照入队前同步订阅，避免快照授权期间漏掉恢复事件。
        if (active && !stream.aborted) {
          (hosted.modelWaitObservers ??= new Set()).add(onModelWait);
          (hosted.executionObservers ??= new Set()).add(onExecution);
        }
        await send("snapshot", { ...snapshot,
          answer_stream: answerStreamIdentity(hosted, active?.id, answerStreaming),
          model_wait: activeModelWait(hosted, active?.id) });
        if (!active) {
          // 无活动操作：直接给出终态，前端据此停止等待
          await send("run_terminal", { run_status: "idle", answer_status: "idle", business_tasks: projectBusinessTasks(snapshot.messages) });
          return;
        }
        if (stream.aborted) return;
        if (answerStreaming && active.streamingMessage) {
          projector.onWatchEvent({ type: "message_update", lane: watch.snapshot.lane, runId: active.id, recovery: true,
            message: active.streamingMessage, event: { type: "text_delta", contentIndex: 0, delta: "", partial: active.streamingMessage } },
          activeAnswerStream(hosted, observedOperationId));
        }
        await new Promise<void>((resolve) => {
          let recoveryFailed = false;
          const recoveryFailure = async () => {
            if (recoveryFailed) return;
            recoveryFailed = true;
            closeObservation();
            await send("error", {message: "执行恢复暂未成功，请稍后重新打开此会话。"}).catch(() => {});
            resolve();
          };
          stream.onAbort(resolve);
          if (stream.aborted) { resolve(); return; }
          // 重连观察复用提问流的心跳协议，覆盖模型重试与工具执行的静默期间。
          heartbeat = setInterval(() => {
            void send("progress", { execution: hosted.activeRequest?.execution?.snapshot(),
              model_wait: activeModelWait(hosted, observedOperationId) }).catch(() => {});
          }, 15_000);
          watch.start((event) => {
            if (stream.aborted || ("runId" in event && event.runId !== observedOperationId)) return;
            if (event.type === "run_end") {
              projector.close();
              clearInterval(heartbeat);
            }
            const projected = projectWatchEvent(event, hosted.activeRequest?.operationId === observedOperationId
              ? hosted.activeRequest?.execution : undefined);
            if (projected) {
              const answer = streamedToolAnswer(projected);
              if (answer) projector.close();
              void send(projected.type, projected as unknown as Record<string, unknown>).catch(() => {});
              if (answer) void send("message_done", {
                text: answer.text, entry_id: answer.entry_id,
              }).catch(() => {});
            }
            if (answerStreaming) projector.onWatchEvent(event, activeAnswerStream(hosted, observedOperationId));
            if (event.type === "run_end") {
              void (async () => {
                await host.resumeOpenOperations(hosted, { actor: user, backend });
                const messages = projectEntries(await hosted.lane.findEntries({ order: "oldestFirst" }, BACKGROUND_CONTEXT), await storedOperationResults(hosted));
                const state = await hosted.lane.inspectExecution(BACKGROUND_CONTEXT);
                if ((state.current?.id ?? state.lastOperationId) !== observedOperationId) {
                  await send("error", {code: "SESSION_OPERATION_CHANGED", message: "会话已开始新的提问，请重新打开以查看最新进度。"});
                  return;
                }
                await send("snapshot", { messages, running: false, operation_id: null, answer_stream: null });
                await send("run_terminal", {
                  run_status: event.status, answer_status: terminalAnswerStatus(event.status),
                  ...(event.status === "failed" ? projectedModelFailure(messages) : {}),
                  business_tasks: projectBusinessTasks(messages),
                });
              })().catch(recoveryFailure).finally(resolve);
            }
          });
          void host.resumeOpenOperations(hosted, { actor: user, backend }).catch(recoveryFailure);
        });
      } catch {
        closeObservation();
        await send("error", {message: "执行恢复暂未成功，请稍后重新打开此会话。"});
      } finally {
        closeObservation();
      }
      } finally { release(); await host.releaseIdle(sessionId); }
    });
  });

  app.post("/sessions/:id/prompt", async (c) => {
    const user = c.get("user");
    const hosted = await host.openSession(user, c.req.param("id"));
    if (!hosted) {
      // 旧会话不可续跑；404 时前端不得自动新建重发
      return c.json({ detail: "会话不存在或为只读历史会话，请新建会话提问" }, 404);
    }
    const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}));
    if (body.protocol_version !== 3) {
      return c.json({ detail: "客户端协议版本过旧，请刷新页面", code: "CLIENT_UPGRADE_REQUIRED" }, 400);
    }
    const input = parsePromptInput(body);
    if (!input) {
      return c.json({ detail: "请求参数不完整或 message 为空/过长" }, 400);
    }
    // 仅同进程测评客户端通过 fetch bindings 指定版本；浏览器请求体和请求头均不能覆盖。
    if (c.env?.evaluationConfigurationVersions) input.configurationVersions = c.env.evaluationConfigurationVersions;
    const token = c.get("token");
    const backend = new BackendClient(config.backendBaseUrl, token, config.backendTimeoutMs);
    const authorize = createHistoryAuthorizer(backend, new NativeSemanticTaskStore(hosted.session));
    // 失权历史按回合屏蔽；当前输入和真正引用的来源仍分别经过后端权限门禁。
    const admitted = await host.admitPrompt(hosted, input, { actor: user, backend, receivedAt: c.get("receivedAt") });
    if (!admitted.ok) {
      const status = ["SESSION_BUSY", "LEGACY_QUERY_REQUIRES_NEW_TURN"].includes(admitted.code) ? 409 : 400;
      return c.json({ detail: admitted.message, code: admitted.code }, status);
    }
    const sessionId = hosted.sessionId;
    const operationId = admitted.operationId;
    // 旧 V3 页面把未知事件误当成 tool_end；支持声明避免灰度期间改变旧页面行为。
    // 数据库模式的启动配置是占位值。是否生成正文由本轮冻结的 answerStream.mode 决定。
    const answerStreaming = c.req.header("X-Agent-Answer-Streaming") === "v1";
    c.header("X-Accel-Buffering", "no");
    // 标题派生自首个问题：原生 setName，列表/详情同源读取
    const currentName = await hosted.session.getName(BACKGROUND_CONTEXT);
    if (input.message && (!currentName || currentName === "问数会话")) {
      await hosted.harness.setName(input.message.slice(0, 24), BACKGROUND_CONTEXT);
    }

    return streamSSE(c, async (stream) => {
      const release = host.retain(sessionId);
      try {
      const timings = admitted.request.timings;
      if (timings) {
        timings.receivedAt = c.get("startedAt");
        timings.reportAtSnapshot = true;
      }
      const streamedCalls = new Set<number>();
      const send = authorizedSender(authorize, async (type, data) =>
      {
        if (store.cluster) await store.cluster.publish(user.id, sessionId, operationId, type,
          { operation_id: operationId, request_id: input.request_id, ...data });
        if (stream.aborted) return;
        await stream.writeSSE({
          event: type,
          data: JSON.stringify({
            protocol_version: 3,
            session_id: sessionId,
            operation_id: operationId,
            request_id: input.request_id,
            ...data,
          }),
        });
        if (timings && timings.firstVisibleAt === undefined && (type === "message_done" && typeof data.text === "string" && data.text.trim() || type === "answer_delta"
          && typeof data.text === "string" && data.text.trim() || type === "snapshot"
          && hasCurrentAnswer(data.messages as ProjectedMessage[]))) timings.firstVisibleAt = performance.now();
        if (type === "answer_reset" || type === "answer_delta" && !streamedCalls.has(Number(data.call_seq))) {
          streamedCalls.add(Number(data.call_seq));
          console.info(JSON.stringify({event: type === "answer_reset" ? "answer_stream_reset" : "answer_stream_started",
            session_id: sessionId, operation_id: operationId, request_id: input.request_id,
            call_seq: data.call_seq, ...(type === "answer_reset" ? {reason: data.reason} : {mode: data.mode})}));
        }
      }, messages => projectQuestionStates(messages, new NativeSemanticTaskStore(hosted.session)),
        () => host.requestExecutions(hosted), admitted.completed ? undefined : admitted.request.execution);
      const previewReport = createInquiryReportPreview(send.denyPreview);
      const projector = new AnswerStreamProjector((type, data) => {
        if (store.cluster || !stream.aborted) void send(type, data).catch(() => {});
      }, (body, signal, automaticCharts, form) => observeRoundExecution(admitted.request.execution, () => previewReport(body, admitted.request, signal, automaticCharts, form)));

      // 观察与驱动分离：浏览器断线只取消观察，不中止执行
      const watch = await host.watch(hosted);
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const closeObservation = () => {
        projector.close();
        clearInterval(heartbeat);
        watch.unsubscribe();
      };
      stream.onAbort(() => { if (store.cluster) clearInterval(heartbeat); else closeObservation(); });
      // 先投影原子快照，再订阅增量事件（原生 watch 的顺序约定）
      await send("accepted", { snapshot: { ...projectSnapshot(watch.snapshot, await storedOperationResults(hosted)),
        answer_stream: answerStreamIdentity(hosted, watch.snapshot.operation?.id, answerStreaming) } }).catch(() => {});
      if (stream.aborted && !store.cluster) closeObservation();
      else watch.start((event) => {
        if ("runId" in event && event.runId !== operationId) return;
        if (stream.aborted && !store.cluster) return;
        if (event.type === "run_end") projector.close();
        const projected = projectWatchEvent(event, admitted.request.execution);
        if (projected) {
          const answer = streamedToolAnswer(projected);
          if (answer) projector.close();
          void send(projected.type, projected as unknown as Record<string, unknown>).catch(() => {});
          if (answer) void send("message_done", {
            text: answer.text, entry_id: answer.entry_id,
          }).catch(() => {});
        }
        if (answerStreaming) projector.onWatchEvent(event, admitted.request.answerStream);
      });
      // 模型重试与工具执行期间没有原生事件可投影；心跳既避免代理按空闲断连，
      // 也让前端能把“仍在执行”和“卡死”区分开。
      if (!stream.aborted) heartbeat = setInterval(() => {
        void send("progress", { execution: admitted.request.execution?.snapshot() }).catch(() => {});
      }, 15_000);
      // “理解问题”阶段没有原生事件：宿主在准备模型上下文时播报读取的话题与指标识别结果。
      const reportActivity: NonNullable<typeof admitted.request.reportActivity> = (activity) => {
        if (store.cluster || !stream.aborted) void send("activity", activity as unknown as Record<string, unknown>).catch(() => {});
      };
      admitted.request.reportActivity = reportActivity;
      admitted.request.reportModelWait = phase => {
        if (store.cluster || !stream.aborted) void send("model_wait", { phase }).catch(() => {});
      };
      admitted.request.reportExecution = execution => {
        if (store.cluster || !stream.aborted) void send("execution", {execution}).catch(() => {});
      };
      try {
        const driven = await host.drivePrompt(hosted, admitted)
          .catch(() => ({ok: false as const, code: "SESSION_CLOSED", message: "会话服务暂时不可用，请稍后查看最终状态。"}))
          .finally(() => projector.close());
        const record = driven.ok && driven.outcome.kind === "settled" ? driven.outcome.outcome : undefined;
        const messages = projectEntries(await hosted.lane.findEntries({ order: "oldestFirst" }, BACKGROUND_CONTEXT), await storedOperationResults(hosted));
        const state = await hosted.lane.inspectExecution(BACKGROUND_CONTEXT);
        if ((state.current?.id ?? state.lastOperationId) !== operationId) {
          await send("error", {code: "SESSION_OPERATION_CHANGED", message: "会话已开始新的提问，请重新打开以查看最新进度。"});
          return;
        }
        await send("snapshot", { messages, running: false, operation_id: null, answer_stream: null }).catch(() => {});
        await send("run_terminal", {
          run_status: record?.status ?? (driven.ok ? "unknown" : "failed"),
          answer_status: terminalAnswerStatus(record?.status),
          // 失败原因透传（如模型网关 402 配额不足），由前端转成通俗提示
          error_code: record?.error?.code ?? null,
          // 错误码无法覆盖所有模型侧失败；带上服务端已脱敏的原因摘要，避免前端只看到“失败了”
          error_message: driven.ok ? null : driven.message,
          ...(record?.status === "failed" ? projectedModelFailure(messages) : {}),
          business_tasks: projectBusinessTasks(messages),
          ...(c.env?.evaluationRequest && admitted.request.diagnostics
            ? {usage: admitted.request.diagnostics.evaluationUsage()} : {}),
          timings_ms: { auth_ms: c.get("authMs"), total_ms: Math.round(performance.now() - c.get("startedAt")),
            model_ms: timings?.model_ms, tool_ms: timings?.tool_ms,
            first_visible_ms: timings?.firstVisibleAt === undefined ? null : Math.round(timings.firstVisibleAt - c.get("startedAt")),
            model_first_token_ms: timings?.modelFirstTokenMs },
        }).catch(() => {});
      } finally {
        closeObservation();
        if (admitted.request.reportActivity === reportActivity) delete admitted.request.reportActivity;
        delete admitted.request.reportModelWait;
        delete admitted.request.reportExecution;
      }
      } finally { release(); await host.releaseIdle(sessionId); }
    });
  });

  return app;
}

function terminalAnswerStatus(status?: string) {
  return status === "completed" ? "ok" : status === "idle" ? "idle" : "failed";
}

function activeAnswerStream(hosted: HostedSession, operationId: string | undefined) {
  const request = hosted.activeRequest;
  return !hosted.readOnlyReason && operationId && request?.operationId === operationId
    ? request.answerStream : undefined;
}

function answerStreamIdentity(hosted: HostedSession, operationId: string | undefined, enabled: boolean | undefined) {
  const stream = enabled ? activeAnswerStream(hosted, operationId) : undefined;
  return stream && stream.mode !== "none" ? {call_seq: stream.callSeq, mode: stream.mode} : null;
}

function activeModelWait(hosted: HostedSession, operationId: string | undefined) {
  const active = hosted.activeRequest;
  return active && active.operationId === operationId ? active.modelWait ?? null : null;
}

function hasCurrentAnswer(messages: ProjectedMessage[]): boolean {
  if (!Array.isArray(messages)) return false;
  let start = messages.length - 1;
  while (start >= 0 && messages[start]?.role !== "user") start -= 1;
  return messages.slice(start + 1).some(message => message.role === "assistant" && message.text?.trim());
}

/** 实时流复用正式回执的交付入口，避免只识别旧版直出快照而漏掉调查报告。 */
function streamedToolAnswer(projected: NonNullable<ReturnType<typeof projectWatchEvent>>) {
  if (projected.type !== "tool_end") return undefined;
  if (projected.answer) return projected.answer;
  const text = receiptDelivery({ role: "toolResult", toolName: projected.tool,
    isError: projected.isError, details: projected.details });
  return text === undefined ? undefined : { text, entry_id: `live:${projected.tool_call_id}` };
}

/** 解析并校验协议 V3 输入；非法字段整体拒绝，不猜测补齐 */
export function parsePromptInput(body: Record<string, unknown>): PromptInput | null {
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const requestId = typeof body.request_id === "string" ? body.request_id.trim() : "";
  if (typeof body.message !== "string" || message.length > MESSAGE_MAX_LENGTH || !requestId || requestId.length > 128) return null;
  const input: PromptInput = { protocol_version: 3, request_id: requestId, message };
  const allowed = new Set(["protocol_version", "request_id", "message", "answers", "clarification_target", "selected_answers", "clarification_selection", "time_override"]);
  if (Object.keys(body).some(key => !allowed.has(key))) return null;
  const hasAnswers = body.answers !== undefined;
  if (hasAnswers && (body.clarification_target !== undefined || body.selected_answers !== undefined || body.clarification_selection !== undefined)) return null;
  if (hasAnswers) {
    if (!Array.isArray(body.answers) || body.answers.length > 20) return null;
    try {
      const answers: ClickAnswerInput[] = body.answers.map(raw => {
        const normalized = normalizeAnswerInput(raw, {channel: "click", operation_id: "http"});
        return {question_id: normalized.question_id, version: normalized.version, choice: normalized.choice};
      });
      if (answers.length) input.answers = answers;
    } catch {
      return null;
    }
  }
  const target = body.clarification_target;
  if (target !== undefined) {
    if (!target || typeof target !== "object" || Array.isArray(target)) return null;
    const candidate = target as Record<string, unknown>;
    if (
      typeof candidate.task_id === "string" && candidate.task_id.trim().length > 0 && candidate.task_id.length <= 128
      && typeof candidate.clarification_id === "string" && candidate.clarification_id.trim().length > 0 && candidate.clarification_id.length <= 128
      && typeof candidate.version === "number"
      && Number.isInteger(candidate.version)
      && candidate.version >= 0
    ) {
      input.clarification_target = {
        task_id: candidate.task_id,
        version: candidate.version,
        clarification_id: candidate.clarification_id,
      };
    } else return null;
  }
  if (body.selected_answers !== undefined) {
    if (!body.selected_answers || typeof body.selected_answers !== "object" || Array.isArray(body.selected_answers)) return null;
    if (!input.clarification_target) return null;
    input.selected_answers = body.selected_answers as Record<string, unknown>;
  }
  const selection = body.clarification_selection;
  if (selection !== undefined) {
    if (!selection || typeof selection !== "object" || Array.isArray(selection)) return null;
    const {frame_id: frameId, option_ids: optionIds, ...extra} = selection as Record<string, unknown>;
    if (Object.keys(extra).length || typeof frameId !== "string" || !frameId.trim() || frameId.length > 128
      || !Array.isArray(optionIds) || !optionIds.length || optionIds.length > 20
      || !optionIds.every(id => typeof id === "string" && id.length > 0 && id.length <= 300)) return null;
    input.clarification_selection = {frame_id: frameId, option_ids: [...new Set(optionIds as string[])]};
  }
  // 前端“切换口径”重查：显式时间覆盖，只接受真实日历日期且 start 不晚于 end。
  const timeOverride = body.time_override;
  if (timeOverride !== undefined) {
    if (!timeOverride || typeof timeOverride !== "object" || Array.isArray(timeOverride)) return null;
    const {start, end, ...extra} = timeOverride as Record<string, unknown>;
    if (Object.keys(extra).length || typeof start !== "string" || typeof end !== "string"
      || !isCalendarDate(start) || !isCalendarDate(end) || start > end) return null;
    input.time_override = {start, end};
  }
  if (!message && !input.answers?.length && !input.clarification_selection && !input.selected_answers) return null;
  return input;
}


export class HistoryAuthorizationError extends Error {
  constructor(readonly code: string, readonly status: 403 | 409 | 503, message?: string) {
    super(message ?? (status === 403 ? "历史结果涉及当前无权查看的机构，暂不能读取此会话。"
      : status === 409 ? "历史结果缺少可复核的范围或结果引用，暂不能安全读取，请新建会话查询。"
      : "历史结果权限暂时无法核验，请稍后重试。"));
  }
}

const executionFailedText = "本轮有查询执行失败，未取得该项结果。";
interface VerifiedResult {
  task_id: string;
  result_id: string;
  row_count?: number;
  truncated?: boolean;
}

class EmptyExecutionFailure extends HistoryAuthorizationError {
  constructor(readonly verified: ReadonlyMap<string, VerifiedResult | undefined>, readonly selections: HistorySelections) {
    super("QUERY_EXECUTION_FAILED", 409, executionFailedText);
  }
}

const failedExecutionDetails = () => ({status: "failed", error_code: "QUERY_EXECUTION_FAILED"});

/** 只用当前权限下的不可变结果引用重建明细入口，缓存的正文、行数和实际数据一律不透传。 */
function restrictedReceipt(details: unknown, error: EmptyExecutionFailure) {
  const receipt = object(details);
  const selected = receipt && error.selections.get(receipt);
  const results: Record<string, unknown>[] = [];
  const failed = selected?.failed === true;
  if (failed) results.push(failedExecutionDetails());
  for (const taskId of selected?.tasks ?? []) {
    const result = error.verified.get(taskId);
    if (result) results.push({kind: "metric_read", status: "succeeded", ...result});
  }
  if (!results.length) return {details: {status: "unavailable"}, is_error: true};
  if (failed && results.length === 1) return {details: results[0], is_error: true};
  return {details: {kind: "semantic_results", status: failed ? "partial" : "succeeded", results}, is_error: false};
}

/** 旧 JSON 缺少执行引用的正文无法证明权限；仅调整展示，不改写历史文件。 */
function legacyMessagesWithVerifiableAnswers(messages: ProjectedMessage[]): ProjectedMessage[] {
  let verifiedSource = false;
  return messages.map(message => {
    if (message.role === "user") verifiedSource = false;
    if (message.role === "tool") {
      const details = object(message.details);
      if (["succeeded", "SUCCEEDED"].includes(String(details?.status))
        && ["metric_query_structured", "metric_ask", "metric_read", "metric_calculate", "data_availability"].includes(String(details?.kind))) verifiedSource = true;
    }
    return message.role === "assistant" && message.text && !verifiedSource
      ? {...message, text: "此旧记录缺少可复核的结果引用，无法确认当前查看权限。原记录已保留，请重新查询。"}
      : message;
  });
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** 单轮提问内共享的复核结果：已验证的任务与机构范围不重复请求 backend。 */
export interface HistoryAuthorizationCache {
  tasks: Map<string, VerifiedResult | undefined>;
  scopes: Set<string>;
  selections: HistorySelections;
  conversation?: string;
  liveTargets?: Map<string, import("./inquiry/target.js").InquiryTargetSnapshot>;
}

/** 缓存的正文不是授权票据；只复核持久化结果引用/范围，绝不重新执行指标 SQL。 */
export async function authorizeHistory(messages: ProjectedMessage[], backend: HistoryBackend,
  cache?: HistoryAuthorizationCache, questionReader?: HistoryQuestionReader): Promise<void> {
  const unknown = (): never => {throw new HistoryAuthorizationError("HISTORY_SCOPE_UNAVAILABLE", 409);};
  const selections: HistorySelections = cache?.selections ?? new WeakMap();
  // 实时事件逐条到达。只在同一个发送器内沿用已经鉴权的目标，历史快照必须自带前序目标。
  const live = messages.length === 1 && messages[0]?.role === "tool" && messages[0].entry_id === "live";
  const targets = new Map(live ? cache?.liveTargets : undefined);
  const sources = historySources(messages.flatMap(message => message.role === "tool" ? [message.details] : []), unknown, selections, targets);
  const {tasks, failedTasks} = sources;
  if ([...failedTasks.values()].includes("unverifiable")) unknown();
  try {
    const conversation = tasks.size ? await questionReader?.conversationId?.() : undefined;
    if (conversation) {
      if (cache && cache.conversation !== conversation) {
        cache.tasks.clear();
        cache.conversation = conversation;
      }
      for (const message of messages) if (message.role === "tool")
        verifyReceiptIdentity(message.tool, message.details, undefined, unknown, conversation);
    }
    const organizationScopes = await resolveHistoryOrganizationScopes(sources, questionReader, unknown);
    const verified = cache?.tasks ?? new Map<string, VerifiedResult | undefined>();
    // 同轮去重仍核对新出现的 result_id，不能借已经授权的 task_id 掩盖另一份结果引用。
    for (const [taskId, resultId] of tasks) if (verified.has(taskId) && resultId
      && verified.get(taskId)?.result_id !== resultId) unknown();
    for (const id of sources.evidenceTasks) if (verified.has(id) && !verified.get(id)?.result_id) unknown();
    const pendingTasks = [...tasks].filter(([taskId]) => failedTasks.has(taskId) || !verified.has(taskId));
    const checked = await Promise.all(pendingTasks.map(async ([taskId, resultId]) => {
      const task = await backend.getTask(taskId);
      if (task.task_id !== taskId || conversation && task.conversation_id !== conversation) unknown();
      if (failedTasks.has(taskId)) {
        if (task.status !== "FAILED" || task.result !== null) unknown();
        return undefined;
      }
      if (task.status !== "SUCCEEDED" || task.result?.task_id && task.result.task_id !== taskId
        || resultId && task.result?.result_id !== resultId) unknown();
      const result = task.result;
      if (sources.evidenceTasks.has(taskId) && !result?.result_id) unknown();
      const ref: VerifiedResult | undefined = result?.result_id ? {
        task_id: taskId, result_id: result.result_id,
        ...(typeof result.row_count === "number" && Number.isSafeInteger(result.row_count) && result.row_count >= 0
          ? {row_count: result.row_count} : {}),
        ...(typeof result.truncated === "boolean" ? {truncated: result.truncated} : {}),
      } : undefined;
      return [taskId, ref] as const;
    }));
    const scopeKey = (codes: string[]) => JSON.stringify([...codes].sort());
    const uniqueScopes = new Map(organizationScopes.map(codes => [scopeKey(codes), codes]));
    const pendingScopes = [...uniqueScopes.values()].filter(codes => !cache?.scopes.has(scopeKey(codes)));
    await Promise.all(pendingScopes.map(async codes => {
      const resolved = await backend.resolveBusinessField("organization", codes);
      if (resolved.status === "temporary_error") throw new HistoryAuthorizationError("HISTORY_AUTHORIZATION_UNAVAILABLE", 503);
      const current = object(resolved.value)?.codes;
      if (resolved.status !== "resolved" || !Array.isArray(current)
        || new Set(current).size !== new Set(codes).size || codes.some(code => !current.includes(code))) {
        throw new HistoryAuthorizationError("HISTORY_PERMISSION_DENIED", 403);
      }
    }));
    for (const ref of checked) if (ref) verified.set(...ref);
    for (const id of sources.sampleTasks) if (verified.get(id)?.truncated) unknown();
    for (const [id, minimum] of sources.requiredRows) {
      const total = verified.get(id)?.row_count;
      if (total !== undefined && total < minimum) unknown();
    }
    for (const codes of pendingScopes) cache?.scopes.add(scopeKey(codes));
    // 后端确认的失败只允许显示固定执行状态，不授予原始快照、段落或结果访问权。
    if (failedTasks.size) throw new EmptyExecutionFailure(verified, selections);
    if (live && cache) cache.liveTargets = targets;
  } catch (error) {
    if (error instanceof HistoryAuthorizationError) throw error;
    if (error instanceof BackendApiError && [401, 403].includes(error.status)) {
      throw new HistoryAuthorizationError("HISTORY_PERMISSION_DENIED", 403);
    }
    if (error instanceof BackendApiError && [404, 409, 422].includes(error.status)) {
      throw new HistoryAuthorizationError("HISTORY_SCOPE_UNAVAILABLE", 409);
    }
    throw new HistoryAuthorizationError("HISTORY_AUTHORIZATION_UNAVAILABLE", 503);
  }
}

/** 只在同一请求的同一批读取内去重。重放新批次和终态快照须重新验证。 */
export function createHistoryAuthorizer(backend: HistoryBackend, questionReader?: HistoryQuestionReader) {
  const fresh = (): HistoryAuthorizationCache => ({tasks: new Map(), scopes: new Set(), selections: new WeakMap()});
  let cache = fresh();
  return Object.assign(
    (messages: ProjectedMessage[]) => authorizeHistory(messages, backend, cache, questionReader),
    // 整体换代，失效前已经在途的核验不得写回当前缓存。
    {
      refresh({keepTargets = false} = {}) {
        const targets = keepTargets && cache.liveTargets ? new Map(cache.liveTargets) : undefined;
        cache = fresh();
        if (targets) cache.liveTargets = targets;
      },
      currentFailure: () => new EmptyExecutionFailure(cache.tasks, cache.selections),
    },
  );
}

function projectRestrictedTurn(turn: ProjectedMessage[], error: HistoryAuthorizationError): ProjectedMessage[] {
  const failed = error instanceof EmptyExecutionFailure;
  const delivery = failed && partialDelivery(turn, error);
  if (delivery && turn.some(m => m.role === "assistant" && m.entry_id === delivery.message.entry_id + ":answer")) {
    return turn.map(message => {
      if (message.role === "user") return message;
      if (message.role === "tool") return message === delivery.message ? {...message, details:delivery.details}
        : {...message, ...restrictedReceipt(message.details, error)};
      const {role, timestamp, entry_id, tools, tool_calls, business_protocol} = message;
      return {role, timestamp, entry_id, tools, ...(tool_calls && {tool_calls}), ...(business_protocol && {business_protocol}),
        text: entry_id === delivery.message.entry_id + ":answer" ? delivery.text : ""};
    });
  }
  const hasResults = failed && turn.some(message => {
    const receipt = message.role === "tool" && object(message.details);
    const selected = receipt && error.selections.get(receipt);
    return selected && [...selected.tasks].some(id => (error.verified.get(id)?.row_count ?? 0) > 0);
  });
  const status = hasResults ? "部分查询执行失败，已取得的结果可在明细中查看。" : executionFailedText;
  return turn.map(message => {
    if (message.role === "user") return {role: message.role, text: message.text, entry_id: message.entry_id, timestamp: message.timestamp};
    if (message.role === "assistant") return {role: message.role, entry_id: message.entry_id, timestamp: message.timestamp,
      text: failed ? status : "此轮历史结果当前不可访问。", tools: [], tool_calls: []};
    if (failed) return {...message, ...restrictedReceipt(message.details, error)};
    return {...message, details: {status: "denied", error_code: error.code, history_redacted: true}, is_error: true};
  });
}

function currentTurnStart(messages: ProjectedMessage[]): number {
  let start = messages.length - 1;
  while (start > 0 && messages[start]?.role !== "user") start--;
  return Math.max(start, 0);
}

/** 原生失败先于重试结果落盘，首段正文也可能先于结果到达。当前请求的可重试错误等终态再展示。 */
function snapshotMessages(messages: ProjectedMessage[], executions: RoundExecutionSnapshot[], operationId: unknown) {
  const current = executions.find(item => item.operation_id === operationId);
  if (!current || current.ended_at !== null) return messages;
  const question = messages[currentTurnStart(messages)];
  if (question?.role !== "user" || question.request_id !== current.request_id) return messages;
  let end = messages.length;
  while (end > 0) {
    const last = messages[end - 1];
    if (last?.role !== "assistant" || !last.retryable || !last.error_code?.startsWith("MODEL_")) break;
    end--;
  }
  return end === messages.length ? messages : messages.slice(0, end);
}

/** 一条旧证据失权时屏蔽整轮正文及明细，保留问题和稳定消息身份；不修改原生账本。 */
export async function redactInaccessibleHistory(messages: ProjectedMessage[], authorize: (messages: ProjectedMessage[]) => Promise<void>,
  onCurrentRestricted?: (error: HistoryAuthorizationError) => void): Promise<ProjectedMessage[]> {
  const turns: ProjectedMessage[][] = [];
  for (const message of messages) {if (message.role === "user" || !turns.length) turns.push([]); turns.at(-1)!.push(message);}
  return (await Promise.all(turns.map(async turn => {
    try {await authorize(turn); return turn;}
    catch (error) {
      if (!(error instanceof HistoryAuthorizationError) || ![403,409].includes(error.status)) throw error;
      if (turn === turns.at(-1)) onCurrentRestricted?.(error);
      return projectRestrictedTurn(turn, error);
    }
  }))).flat();
}

function questionsOnly(messages: unknown): ProjectedMessage[] {
  return Array.isArray(messages) ? (messages as ProjectedMessage[]).flatMap(message => message.role === "user"
    ? [{role: message.role, ...(message.request_id ? {request_id: message.request_id} : {}), text: message.text, timestamp: message.timestamp, entry_id: message.entry_id}] : []) : [];
}
const finalSnapshot = (messages: ProjectedMessage[]) => ({
  messages, running: false, operation_id: null, answer_stream: null, question_states: [],
});

/** 授权与事件发送串行；问题状态在同样的脱敏结果上定向读取，失权题不随快照泄露。 */
export function authorizedSender(authorize: ReturnType<typeof createHistoryAuthorizer>,
  emit: (type: string, data: Record<string, unknown>) => Promise<unknown>,
  readQuestionStates?: (messages: ProjectedMessage[]) => ReturnType<typeof projectQuestionStates>,
  readExecutions?: () => ReturnType<HarnessHost["requestExecutions"]>,
  promptExecution?: RoundExecution) {
  let terminalPublished = false;
  let terminalEventPublished = false;
  let observedOperation: string | undefined;
  const executionVersions = new Map<string, RoundExecutionSnapshot>();
  const rememberExecution = (execution: RoundExecutionSnapshot) => {
    const previous = executionVersions.get(execution.operation_id);
    if (previous && (previous.ended_at !== null || previous.observed_at > execution.observed_at)) return false;
    if (previous && JSON.stringify(previous) === JSON.stringify(execution)) return false;
    executionVersions.set(execution.operation_id, execution);
    return true;
  };
  const write = async (type: string, data: Record<string, unknown>, execution = promptExecution) => {
    if (terminalPublished && type !== "run_terminal") return;
    if (type === "run_terminal" && terminalEventPublished) return;
    if (["execution", "progress"].includes(type) && object(data.execution)?.schema_version === 1) {
      const execution = data.execution as RoundExecutionSnapshot;
      if (observedOperation && observedOperation !== execution.operation_id || !rememberExecution(execution)) return;
    }
    const current = observedOperation ? executionVersions.get(observedOperation) : undefined;
    if (type === "tool_start" && (isAnswerDeliveryTool(String(data.tool)) || current?.model_phase === "streaming" || typeof current?.ended_at === "number")) return;
    if (type === "model_wait" && (current?.model_phase === "streaming" || typeof current?.ended_at === "number")) return;
    // 提问流与本机新预览共用已授权正文的交付阶段；恢复或共享日志中的旧正文只展示。
    if (!restriction && ["answer_delta", "message_done"].includes(type) && typeof data.text === "string" && data.text.trim())
      execution?.markFinalAnswer();
    if (readExecutions && ["snapshot", "accepted", "run_terminal"].includes(type)) {
      const executions = await readExecutions();
      const snapshot = object(data.snapshot);
      const operation = data.operation_id ?? snapshot?.operation_id;
      if (typeof operation === "string") observedOperation = operation;
      for (const execution of executions) rememberExecution(execution);
      const target = snapshot ?? data;
      const enriched: Record<string, unknown> = {...target, executions};
      if (target.running && Array.isArray(target.messages))
        enriched.messages = snapshotMessages(target.messages as ProjectedMessage[], executions, operation);
      data = snapshot ? {...data, snapshot: enriched} : enriched;
    }
    if (restriction?.status === 403 && type === "snapshot" && Array.isArray(data.messages)) {
      // 快照及进度读取期间也可能收到预览拒权，发送前再次屏蔽当前轮。
      const messages = data.messages as ProjectedMessage[];
      const start = currentTurnStart(messages);
      data = {...data, question_states: [], messages: [
        ...messages.slice(0, start), ...projectRestrictedTurn(messages.slice(start), restriction),
      ]};
    }
    if (type === "run_terminal" || type === "snapshot" && data.running === false) terminalPublished = true;
    if (type === "run_terminal") terminalEventPublished = true;
    return emit(type, data);
  };
  let pending: Promise<unknown> = Promise.resolve();
  let restriction: HistoryAuthorizationError | undefined;
  let liveTools: ToolReceipt[] = [];
  let partial: ReturnType<typeof partialDelivery>;
  // 在途请求的普通执行失败不得降级已收到的拒权。跨批次只保留失败状态，使用新复核的回执身份。
  function restrict(error: unknown): HistoryAuthorizationError {
    const next = error instanceof HistoryAuthorizationError ? error : new HistoryAuthorizationError("HISTORY_AUTHORIZATION_UNAVAILABLE", 503);
    if (restriction && (restriction.status === 403 ||
        (!(restriction instanceof EmptyExecutionFailure) && next instanceof EmptyExecutionFailure))) return restriction;
    partial = undefined;
    restriction = next;
    return next;
  }

  const send = (type: string, data: Record<string, unknown>, bodySources?: ProjectedMessage[], liveExecution?: () => RoundExecution | undefined): Promise<unknown> => {
    pending = pending.then(() => observeRoundExecution(promptExecution, async () => {
      if (terminalPublished && type !== "run_terminal") return;
      // 终态用新授权复核实际落盘的整轮来源，不能沿用首段发布时的权限。
      if (type === "snapshot" && data.running === false) {
        authorize.refresh();
        if (restriction instanceof EmptyExecutionFailure) restrict(authorize.currentFailure());
      }
      if (bodySources && (!restriction || restriction instanceof EmptyExecutionFailure)) {
        try {
          await authorize(bodySources);
        } catch (error) {
          const problem = restrict(error);
          if (!(problem instanceof EmptyExecutionFailure)) {
            await write("error", {code: problem.code, message: problem.message});
            return;
          }
        }
        if (restriction instanceof EmptyExecutionFailure) partial = partialDelivery(bodySources, authorize.currentFailure());
      }
      if (restriction) {
        if (type === "answer_reset") return write(type, data);
        if (restriction instanceof EmptyExecutionFailure && type === "message_done" && partial) {
          if (data.entry_id === "live:" + partial.message.tool_call_id && data.text === partial.text)
            await write(type, {entry_id:data.entry_id, text:partial.text});
          return;
        }
        if (type === "snapshot" && data.running === false) {
          const all = Array.isArray(data.messages) ? data.messages as ProjectedMessage[] : [];
          // 本轮工具事件与落盘之间可能存在时差。即使最终快照没有失败回执，也不能恢复原始正文。
          let safe: ProjectedMessage[];
          try {
            safe = await redactInaccessibleHistory(all, authorize, restrict);
            // 复核结果按原始回执身份记录，不再从已投影的展示数据反推来源。
            const start = currentTurnStart(all);
            const turn = all.slice(start);
            partial = restriction instanceof EmptyExecutionFailure ? partialDelivery(turn, restriction) : undefined;
            safe = [...safe.slice(0, start), ...projectRestrictedTurn(turn, restriction)];
          } catch (error) {
            restrict(error);
            safe = questionsOnly(all);
          }
          await write(type, finalSnapshot(safe));
          return;
        }
        if (type === "run_terminal") {
          const status = String(data.run_status);
          await write(type, {run_status: ["completed", "failed", "aborted", "idle"].includes(status) ? status : "unknown",
            ...(partial && restriction instanceof EmptyExecutionFailure
              ? {answer_status: terminalAnswerStatus(status)} : {answer_status: "failed", error_code: restriction.code}),
            business_tasks: []});
          return;
        }
        if (type === "error" && data.code === "SESSION_OPERATION_CHANGED") {
          await write(type, {code: "SESSION_OPERATION_CHANGED", message: "会话已开始新的提问，请重新打开以查看最新进度。"});
          return;
        }
        // 失败的分析回执没有授权正文；独立查询的结果引用仍可逐份复核。
        if (!(restriction instanceof EmptyExecutionFailure && type === "tool_end")) return;
      }
      const snapshot = object(data.snapshot);
      const messages = data.messages ?? snapshot?.messages;
      const operation = data.operation_id ?? snapshot?.operation_id;
      if (typeof operation === "string") observedOperation = operation;
      const invalidIdentity = (): never => { throw new HistoryAuthorizationError("HISTORY_SCOPE_UNAVAILABLE", 409); };
      try {
        if (Array.isArray(messages)) {
          const safe = await redactInaccessibleHistory(messages as ProjectedMessage[], authorize, error => {
            // accepted 可能仍是上一轮的快照；仅观察中的本轮失权会限制后续正文。
            if (type === "snapshot") restrict(error);
          });
          if (type === "snapshot" && (!restriction || restriction instanceof EmptyExecutionFailure)) {
            const original = messages as ProjectedMessage[];
            liveTools = original.slice(currentTurnStart(original)).filter((m): m is ToolReceipt => m.role === "tool");
            if (restriction) partial = partialDelivery(liveTools, restriction);
          }
          // 重连时首批工具可能只在快照中。仅从已授权的当前操作补入实时目标。
          if (type === "snapshot" && observedOperation) {
            const original = messages as ProjectedMessage[];
            const turn = original.slice(currentTurnStart(original));
            const id = turn[0]?.role === "user" ? turn[0].request_id : undefined;
            const current = executionVersions.get(observedOperation);
            if (!id || !current || current.request_id === id) {
              for (const message of turn) {
                if (message.role !== "tool") continue;
                verifyReceiptIdentity(message.tool, message.details, observedOperation, invalidIdentity);
                if (!restriction && object(object(message.details)?.inquiry_target_snapshot)?.operationId === observedOperation)
                  await authorize([{...message, entry_id: "live"}]);
              }
            }
          }
          const states = readQuestionStates ? {question_states: await readQuestionStates(safe)} : {};
          data = data.messages ? {...data, messages: safe, ...states} : {...data, snapshot: {...snapshot, messages: safe, ...states}};
        }
        if (type === "tool_end") {
          const event: ProjectedMessage = {role: "tool", tool: typeof data.tool === "string" ? data.tool : "",
            tool_call_id: typeof data.tool_call_id === "string" ? data.tool_call_id : "",
            details: data.details, is_error: Boolean(data.isError), timestamp: null, entry_id: "live"};
          verifyReceiptIdentity(event.tool, event.details, observedOperation, invalidIdentity);
          await authorize([event]);
          liveTools.push(event);
          if (restriction instanceof EmptyExecutionFailure) {
            const verified = partialDelivery(liveTools, restriction);
            if (verified?.message === event) {
              partial = verified;
              await write(type, {tool:event.tool, tool_call_id:event.tool_call_id, details:verified.details, isError:false});
              return;
            }
            const safe = restrictedReceipt(data.details, restriction);
            if (safe.is_error) return;
            data = {tool: data.tool, tool_call_id: data.tool_call_id, details: safe.details, isError: false};
          }
        }
      } catch (error) {
        restriction = restrict(error);
        if (restriction instanceof EmptyExecutionFailure && type === "tool_end") {
          const safe = restrictedReceipt(data.details, restriction);
          await write(type, {tool: data.tool, tool_call_id: data.tool_call_id, isError: safe.is_error,
            details: safe.is_error ? failedExecutionDetails() : safe.details});
          // 失败状态已在该项回执中展示。是否仍有可交付的报告要等本轮结束。
        } else {
          await write("error", {code: restriction.code, message: restriction.message});
          if (type === "snapshot" && data.running === false) await write(type, finalSnapshot(questionsOnly(messages)));
        }
        return;
      }
      // 复核在途时，另一条预览请求可能已明确告知当前操作失权。
      if (restriction?.status === 403 && type !== "snapshot" && type !== "run_terminal") return;
      await write(type, data, liveExecution?.());
    }));
    return pending;
  };
  return Object.assign(send, {
    beginBatch() {
      authorize.refresh({keepTargets: true});
      if (restriction instanceof EmptyExecutionFailure) restrict(authorize.currentFailure());
    },
    denyPreview(this: void) {
      authorize.refresh();
      restrict(new HistoryAuthorizationError("HISTORY_PERMISSION_DENIED", 403));
    },
  });
}
