/** 会话日志是原生账本的只读投影；一条用户消息为一轮，工具任务与模型重试均归属该轮。 */
import {
  BACKGROUND_CONTEXT,
  operationMeta,
  operationResult,
  value,
  type Entry,
  type JsonlSessionMetadata,
  type OperationMeta,
  type OperationResultRecord,
  type Session,
  type StoredValue,
} from "@earendil-works/pi-agent-core";
import { businessEvidences } from "./answerEvidence.js";
import { queryLogTrace } from "./queryLogTrace.js";
import { modelUsage } from "./modelUsage.js";
import { Hono } from "hono";
import type { BackendUser } from "./backendClient.js";
import type { AgentServiceConfig } from "./config.js";
import type { EvaluationService } from "./evaluation/service.js";
import type { HarnessHost, RequestAssociation } from "./harnessHost.js";
import { getLegacySession, listLegacySessions, projectLegacyMessages, type LegacySession } from "./legacySessions.js";
import type { NativeSessionStore } from "./nativeSessions.js";
import { NativeSemanticTaskStore } from "./semantic-task/store.js";
import { terminalDisplayStatus, type ExecutionDisplayStatus } from "./executionPresentation.js";
import { deliveryRevisions, regressionGroup, regressionName, regressionPreview, type RevisionNote } from "./logReview.js";
import { EvaluationError, evaluationIdentity, evaluationRecord, evaluationVersion } from "./evaluation/store.js";
import { canReadAllLogs, auditOwner, auditScope, auditSessionRows, localAuditOwner, type AuditOwner } from "./auditOwnership.js";
import { auditCatalog, auditDuration, auditFacets, auditSince, matchesOwner, byActivity } from "./auditCatalog.js";
import { createDiagnosticReader } from "./diagnosticRoutes.js";
import { hasModule } from "./moduleAccess.js";
import { diagnosticExecutionAnomaly } from "./diagnosticPresentation.js";
import { projectEntries, type ProjectedMessage } from "./sessionProjection.js";
import {
  MODEL_DEADLINE_EXCEEDED,
  MODEL_FIRST_RESPONSE_TIMEOUT,
  MODEL_STREAM_IDLE_EXCEEDED,
} from "./models.js";

export type LogStatus = ExecutionDisplayStatus;
export interface LogStep {
  id: string;
  name: string;
  status: LogStatus;
  duration_ms: number | null;
  note: string;
  usage?: ReturnType<typeof modelUsage>;
}
export interface LogRound {
  id: string;
  number: number;
  question: string;
  answers: string[];
  started_at: number | null;
  ended_at: number | null;
  duration_ms: number | null;
  status: LogStatus;
  retry_count: number;
  operation_id: string | null;
  request_id: string | null;
  model: string | null;
  error_code: string | null;
  task_ids: string[];
  attachments?: ReturnType<typeof logAttachments>;
  steps: LogStep[];
  query_started: boolean;
  access_restricted: boolean;
  structured_input?: boolean;
  trace?: NonNullable<ReturnType<typeof queryLogTrace>> & {
    revision_notes?: RevisionNote[];
    first_visible_ms: number | null;
    model_first_token_ms: number[];
  };
  context: { organizations: string[]; dates: string[]; metrics: string[] };
}
export interface LogSession {
  owner?: AuditOwner;
  session_id: string;
  title: string;
  created_at: number;
  last_active_at: number;
  rounds: LogRound[];
  legacy: boolean;
}
type ListRound = Pick<LogRound, "status" | "duration_ms" | "question"> & { answers?: string[] };
type ListSession = Omit<LogSession, "rounds"> & { rounds: ListRound[] };
type Variables = { user: BackendUser; token: string; startedAt: number; authMs: number };
type Redact = (
  messages: ProjectedMessage[],
  token: string,
  reader?: NativeSemanticTaskStore,
) => Promise<ProjectedMessage[]>;
const object = (input: unknown): Record<string, unknown> | undefined =>
  input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : undefined;
const text = (input: unknown): string | null =>
  typeof input === "string" && input.trim() ? input : null;
const duration = (input: unknown): number | null =>
  typeof input === "number" && Number.isFinite(input) && input >= 0 ? input : null;
const toolNames: Record<string, string> = {
  metric_search: "指标检索",
  organization_search: "机构检索",
  organization_resolve: "机构匹配",
  metric_query: "指标查询",
  topic_query: "主题指标查询",
  metric_availability: "查询数据覆盖范围",
  analysis_read: "读取分析结果",
  analysis_chart: "生成图表",
  analysis_answer: "整理系统回答",
  conversation_reply: "交付系统回答",
  business_knowledge_search: "检索业务知识",
  session_history_read: "读取会话历史",
  metric_ask: "指标查询",
  metric_read: "读取查询结果",
  analysis_execute: "执行分析查询",
  analysis_query: "执行分析查询",
  analysis_calculate: "结果计算",
  analysis_cohort: "机构集合分析",
  analysis_report: "整理分析结果",
  business_skill_read: "读取业务知识",
  inquiry_context: "确认查询条件",
  inquiry_query: "执行指标查询",
};

/** 仅提取已授权回执中的明确字段；不解析模型正文推断机构、指标或日期。 */
function receiptContext(messages: ProjectedMessage[]): {
  task_ids: string[];
  context: LogRound["context"];
  failed: boolean;
  restricted: boolean;
} {
  const tasks = new Set<string>(),
    organizations = new Set<string>(),
    dates = new Set<string>(),
    metrics = new Set<string>();
  let restricted = false;
  const collect = (input: unknown): void => {
    if (Array.isArray(input)) {
      input.forEach(collect);
      return;
    }
    const node = object(input);
    if (!node) return;
    if (node.history_redacted === true) {
      restricted = true;
      return;
    }
    if (text(node.task_id)) tasks.add(String(node.task_id));
    for (const [key, val] of Object.entries(node)) {
      const target = ["org_name", "organization_name", "matched_org_name"].includes(key)
        ? organizations
        : ["date", "stat_date", "query_date", "start_date", "end_date"].includes(key)
          ? dates
          : ["metric_name", "metric_code"].includes(key)
            ? metrics
            : undefined;
      if (target && text(val)) target.add(String(val));
      if (val && typeof val === "object") collect(val);
    }
  };
  messages
    .filter((message) => message.role === "tool")
    .forEach((message) => collect(message.details));
  const last = messages.filter((message) => message.role === "tool").at(-1);
  const finalReceipt = last?.role === "tool" ? object(last.details) : undefined;
  const failed =
    last?.role === "tool" && !restricted
      ? last.is_error ||
        ["failed", "error", "argument_error", "denied"].includes(
          text(finalReceipt?.status)?.toLowerCase() ?? "",
        ) ||
        finalReceipt?.outcome === "incomplete"
      : false;
  return {
    task_ids: [...tasks],
    context: { organizations: [...organizations], dates: [...dates], metrics: [...metrics] },
    failed,
    restricted,
  };
}

function operationFor(
  entries: Entry[],
  metas: OperationMeta[],
  results: OperationResultRecord[],
): string | undefined {
  const first = entries.find((entry) => entry.type === "message" && entry.message.role === "user");
  if (!first) return undefined;
  const meta = metas.find(
    (meta) => meta.intent.kind === "run" && meta.intent.promptEntryIds.includes(first.id),
  );
  if (meta) return meta.operationId;
  const ids = new Set(entries.map((entry) => entry.id));
  return results.find((result) => result.kind === "run" && result.tipId && ids.has(result.tipId))
    ?.operationId;
}

function groupTurns(messages: ProjectedMessage[]) {
  const turns: ProjectedMessage[][] = [];
  for (const message of messages) {
    if (message.role === "user") turns.push([]);
    turns.at(-1)?.push(message);
  }
  return turns;
}

// 仅保留历史重授权后可展示的结果字段，未选中及失败的工具回执不作为答案展示。
function logAttachments(messages: ProjectedMessage[]) {
  return messages.flatMap((message) => {
    if (
      message.role !== "tool" ||
      message.is_error ||
      object(message.details)?.answer_selected === false
    )
      return [];
    return businessEvidences(message.details).flatMap((evidence) => {
      const data = object(evidence);
      if (
        !data ||
        evidence.status !== "succeeded" ||
        data.answer_selected === false ||
        !["business_report", "metric_ask", "metric_read", "metric_query_structured"].includes(
          evidence.kind,
        )
      )
        return [];
      const report = evidence.kind === "business_report" ? object(data.report) : undefined;
      if (!report && !Array.isArray(data.rows)) return [];
      return [
        {
          kind: evidence.kind,
          status: evidence.status,
          columns: data.columns,
          rows: data.rows,
          row_count: evidence.row_count,
          truncated: data.truncated,
          gaps: data.gaps,
          ...(report
            ? {
                report: {
                  summary: report.summary,
                  sections: report.sections,
                  presentation: report.presentation,
                  charts: report.charts,
                },
              }
            : {}),
        },
      ];
    });
  });
}

function answersOf(turn: ProjectedMessage[]) {
  return [...new Set(turn.flatMap(message =>
    message.role === "assistant" && message.text.trim() ? [message.text] : [],
  ))];
}

/** 列表和详情按同一条用户消息关联原生终态与计时，不从回复或工具状态推断成功。 */
function logTurns(
  entries: Entry[],
  messages: ProjectedMessage[],
  metas: OperationMeta[] = [],
  results: OperationResultRecord[] = [],
  requests: StoredValue<RequestAssociation>[] = [],
) {
  const rawTurns = new Map<string, Entry[]>();
  let current: Entry[] | undefined;
  for (const entry of entries) {
    if (entry.type === "message" && entry.message.role === "user") {
      current = [];
      rawTurns.set(entry.id, current);
    }
    current?.push(entry);
  }
  return groupTurns(messages).map((visible) => {
    const user = visible.find((message) => message.role === "user");
    const raw = user ? rawTurns.get(user.entry_id) ?? [] : [];
    const operationId = operationFor(raw, metas, results);
    const result = results.find((result) => result.operationId === operationId);
    const request = requests.find((request) => request.value.operationId === operationId);
    const execution = request?.value.execution;
    const status: LogStatus = result ? terminalDisplayStatus(result.status)
      : execution?.capture_complete && execution.ended_at === null ? "running" : "unknown";
    const startedAt = result?.startedAt ?? request?.value.createdAt ?? user?.timestamp ?? null;
    const endedAt = result?.endedAt ?? null;
    const elapsed = auditDuration(request?.value.timings_ms?.drive_total, startedAt, endedAt);
    return { user, raw, visible, operationId, result, request, status, startedAt, endedAt, elapsed };
  });
}

export function projectLogRounds(
  entries: Entry[],
  messages: ProjectedMessage[],
  metas: OperationMeta[] = [],
  results: OperationResultRecord[] = [],
  requests: StoredValue<RequestAssociation>[] = [],
  includeRevisions = false,
): LogRound[] {
  return logTurns(entries, messages, metas, results, requests).map((turn, index) => {
    const { user, raw, visible, operationId, result, request, status, startedAt, endedAt, elapsed } = turn;
    const prompt = raw[0];
    // 只标记纯文本无法重放的点击，选项标识和原始入参均不对外投影。
    const structured = prompt?.type === "message" && prompt.message.role === "user" &&
      ("clickAnswers" in prompt.message || "displayText" in prompt.message);
    const receipt = receiptContext(visible);
    const answers = answersOf(visible);
    const attachments = !receipt.restricted && status === "success" && answers.length ? logAttachments(visible) : [];
    const assistants = raw.filter(
      (entry) => entry.type === "message" && entry.message.role === "assistant",
    );
    const lastAssistant = assistants.at(-1);
    const publicError = visible.some((message) => message.role === "assistant" && message.error);
    let retryCount = 0,
      modelIndex = 0,
      toolIndex = 0;
    const steps: LogStep[] = [];
    const timings = request?.value.timings_ms;
    const modelDurations = timings?.model.length === assistants.length ? timings.model : [];
    const toolEntries = raw.filter(
      (entry) => entry.type === "message" && entry.message.role === "toolResult",
    );
    const serialTools = assistants.every(
      (entry) =>
        entry.type !== "message" ||
        entry.message.role !== "assistant" ||
        entry.message.content.filter((block) => block.type === "toolCall").length <= 1,
    );
    const toolDurations =
      serialTools && timings?.tools.length === toolEntries.length ? timings.tools : [];
    for (const [rawIndex, entry] of raw.entries()) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role === "assistant") {
        const previous = raw[rawIndex - 1];
        const retry =
          previous?.type === "message" &&
          previous.message.role === "assistant" &&
          previous.message.stopReason === "error" &&
          entry.parentId === previous.id;
        if (retry) {
          retryCount += 1;
          // 重试等待只使用两次持久化时间戳的差值，不拿总耗时均摊。
          const wait = duration(message.timestamp - previous.timestamp);
          steps.push({
            id: `${entry.id}:retry`,
            name: "等待重试",
            status: "success",
            duration_ms: wait,
            note: `第 ${retryCount} 次自动重试`,
          });
        }
        steps.push({
          id: entry.id,
          name: retry ? "模型调用（重试）" : "模型调用",
          status:
            message.stopReason === "error" || message.stopReason === "length"
              ? "failed"
              : message.stopReason === "aborted"
                ? "cancelled"
                : "success",
          duration_ms: duration(modelDurations[modelIndex]),
          usage: modelUsage(message.usage),
          note:
            message.stopReason === "error"
              ? "模型调用失败"
              : message.stopReason === "length"
                ? "模型输出达到长度限制"
                : message.content.some((block) => block.type === "toolCall")
                  ? "生成工具调用"
                  : "生成系统回答",
        });
        modelIndex += 1;
      } else if (message.role === "toolResult" && !receipt.restricted) {
        steps.push({
          id: entry.id,
          name: toolNames[message.toolName] ?? message.toolName,
          status:
            message.isError ||
            receiptContext(visible.filter((item) => item.entry_id === entry.id)).failed
              ? "failed"
              : "success",
          duration_ms:
            duration(timings?.tool_calls?.[message.toolCallId]) ??
            duration(toolDurations[toolIndex]),
          note:
            message.isError ||
            receiptContext(visible.filter((item) => item.entry_id === entry.id)).failed
              ? "工具返回失败，请查看本轮回答与查询详情"
              : "工具已返回",
        });
        toolIndex += 1;
      }
    }
    // 没有生成终态的轮次不推断为成功；老记录缺测量值保持为空。
    if (!steps.length || status === "running")
      steps.push({
        id: `${user?.entry_id}:terminal`,
        name: status === "running" ? "等待执行完成" : "执行记录",
        status,
        duration_ms: null,
        note:
          status === "running" ? "该轮尚无完成记录，刷新可查看最新状态" : "历史记录未保存分步耗时",
      });
    const model = assistants.find(
      (entry) =>
        entry.type === "message" && entry.message.role === "assistant" && entry.message.model,
    );
    const modelError =
      lastAssistant?.type === "message" && lastAssistant.message.role === "assistant"
        ? lastAssistant.message.errorMessage
        : undefined;
    const timeout = [
      MODEL_FIRST_RESPONSE_TIMEOUT,
      MODEL_DEADLINE_EXCEEDED,
      MODEL_STREAM_IDLE_EXCEEDED,
    ].find((code) => modelError?.startsWith(code));
    const error = timeout ?? result?.error?.code ?? (publicError ? "MODEL_RESPONSE_FAILED" : null);
    const canTrace = !receipt.restricted && operationId && request && user?.role === "user" &&
      (!user.request_id || request.address.key === "request/" + user.request_id);
    const revisions = canTrace && includeRevisions && user.request_id && status === "success"
      ? deliveryRevisions(raw, visible) : [];
    const trace = canTrace ? queryLogTrace(visible, operationId, revisions.length > 0) : undefined;
    return {
      ...(structured ? {structured_input:true} : {}),
      id: user?.entry_id ?? `legacy-${index}`,
      number: index + 1,
      question: user?.role === "user" ? user.text : "",
      answers,
      ...(attachments.length ? {attachments} : {}),
      started_at: startedAt,
      ended_at: endedAt,
      duration_ms: elapsed,
      status,
      retry_count: retryCount,
      operation_id: operationId ?? null,
      request_id: request?.address.key.replace(/^request\//u, "") ?? null,
      model:
        model?.type === "message" && model.message.role === "assistant"
          ? model.message.model
          : null,
      error_code: error ?? (status === "failed" ? "EXECUTION_FAILED" : null),
      task_ids: receipt.restricted ? [] : receipt.task_ids,
      ...(trace ? {trace: {...trace, ...(revisions.length ? {revision_notes: revisions}:{}), first_visible_ms: duration(timings?.first_visible_ms),
        model_first_token_ms: timings?.model_first_token_ms?.filter(value => duration(value) !== null) ?? []}} : {}),
      context: receipt.restricted ? { organizations: [], dates: [], metrics: [] } : receipt.context,
      steps,
      query_started: receipt.task_ids.length > 0,
      access_restricted: receipt.restricted,
    };
  });
}

function inRange(session: ListSession, since: number, errors: boolean) {
  return session.rounds.length > 0 && session.last_active_at >= since &&
    (!errors || session.rounds.some((round) => round.status === "failed"));
}

function logStats(sessions: Pick<ListSession, "owner" | "rounds">[]) {
  const rounds = sessions.flatMap(session => session.rounds);
  const measured = rounds.flatMap(round => {
    const ms = duration(round.duration_ms);
    return ms === null ? [] : [ms];
  });
  return {
    sessions: sessions.length,
    users: new Set(sessions.flatMap(s => s.owner ? [s.owner.user_id] : [])).size,
    rounds: rounds.length,
    failed_rounds: rounds.filter(round => round.status === "failed").length,
    average_duration_ms: measured.length ? measured.reduce((sum, ms) => sum + ms, 0) / measured.length : null,
  };
}

export function filterLogSessions(
  sessions: ListSession[],
  options: { search: string; range: string; errors: boolean; page: number; pageSize: number; order?: string },
  now = Date.now(),
) {
  const since = auditSince(options.range, now);
  const query = options.search.trim().toLocaleLowerCase();
  const filtered = sessions
    .filter((session) => inRange(session, since, options.errors))
    .filter(
      (session) =>
        !query ||
        [
          session.title,
          ...session.rounds.flatMap((round) => [round.question, ...(round.answers ?? [])]),
        ].some((text) => text.toLocaleLowerCase().includes(query)),
    )
    .sort(byActivity(options.order));
  const page = Math.min(options.page, Math.max(1, Math.ceil(filtered.length / options.pageSize)));
  return {
    items: filtered.slice((page - 1) * options.pageSize, page * options.pageSize).map((session) => {
      const { rounds, ...metadata } = session;
      return {
        ...metadata,
        round_count: rounds.length,
        failed_count: rounds.filter((round) => round.status === "failed").length,
        status: rounds.at(-1)?.status ?? "unknown",
        last_question: rounds.at(-1)?.question ?? "",
        matched_text: query
          ? (rounds
              .flatMap((round) => [round.question, ...(round.answers ?? [])])
              .find((text) => text.toLocaleLowerCase().includes(query)) ?? null)
          : null,
      };
    }),
    total: filtered.length,
    page,
    page_size: options.pageSize,
    stats: logStats(filtered),
  };
}

type NativeLogSession = Session<JsonlSessionMetadata>;

async function readLogRecords(session: NativeLogSession) {
  const entries = await session.findEntries({ order: "asc" }, BACKGROUND_CONTEXT);
  const results = (await session.scanValues(operationResult(""), BACKGROUND_CONTEXT)).map(r => r.value);
  const metas = (await session.scanValues(operationMeta(""), BACKGROUND_CONTEXT)).map(r => r.value);
  const requests = await session.scanValues(
    value<RequestAssociation>("askmetric", "request/"),
    BACKGROUND_CONTEXT,
  );
  return { entries, results, metas, requests };
}

function lastActivity(createdAt: number, rounds: Pick<LogRound, "started_at" | "ended_at">[]) {
  return rounds.reduce((latest, round) =>
    Math.max(latest, round.started_at ?? 0, round.ended_at ?? 0), createdAt);
}

function legacyHeader(actor: BackendUser, legacy: LegacySession) {
  return {
    owner: auditOwner({owner_user_id: actor.id, owner_username: actor.username, owner_display_name: actor.display_name, owner_org_code: actor.org_code, owner_org_name: actor.org_name}),
    session_id: legacy.id,
    title: legacy.title,
    created_at: legacy.createdAt,
    last_active_at: legacy.lastActiveAt,
    legacy: true,
  };
}

/** 搜索只使用本次授权后可见的问答；不构造详情的步骤、指标和工具上下文。 */
function withSearchText(summary: ListSession, authorized: ProjectedMessage[]): ListSession {
  const turns = groupTurns(authorized);
  return {
    ...summary,
    rounds: summary.rounds.map((round, index) => {
      const turn = turns[index] ?? [];
      const user = turn[0];
      return { ...round, question: user?.role === "user" ? user.text : "", answers: answersOf(turn) };
    }),
  };
}

/** 只缓存已结束会话的列表字段。正文、工具回执、授权结论均不进入缓存。 */
function localLogSummaries(host: HarnessHost, redact: Redact) {
  const cache = new Map<string, { modifiedAt: number; summary: ListSession }>();
  return async (
    actor: BackendUser,
    metadata: JsonlSessionMetadata,
    eligible: (summary: ListSession) => boolean,
    searchToken?: string,
  ) => {
    // 创建快照不完整时需要用当前账号补充归属，调岗或改名后重新生成。
    const key = JSON.stringify([actor.id, actor.username, actor.display_name, actor.org_code,
      actor.org_name, metadata.id, metadata.createdAt]);
    const cached = cache.get(key);
    if (cached && cached.modifiedAt === metadata.modifiedAt) {
      if (!eligible(cached.summary)) return;
      if (searchToken === undefined) return cached.summary;
    }
    return host.readAuditSession(actor, metadata.id, async session => {
      const { entries, results, metas, requests } = await readLogRecords(session);
      const users = projectEntries(entries.filter(e => e.type === "message" && e.message.role === "user"));
      const turns = logTurns(entries, users, metas, results, requests);
      const rounds = turns.map(({ user, startedAt, endedAt, status, elapsed }, index) => ({
        question: index === turns.length - 1 ? user?.text ?? "" : "",
        status, duration_ms: elapsed, started_at: startedAt, ended_at: endedAt,
      }));
      const summary = {
        owner: await localAuditOwner(session, actor),
        session_id: metadata.id,
        title: (await session.getName(BACKGROUND_CONTEXT)) ?? "问数会话",
        created_at: metadata.createdAt,
        last_active_at: lastActivity(metadata.createdAt, rounds),
        rounds,
        legacy: false,
      };
      if (rounds.length && Number.isFinite(metadata.modifiedAt) &&
          rounds.every(r => r.status !== "running" && r.status !== "unknown")) {
        if (cache.size >= 1000 && !cache.has(key)) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(key, { modifiedAt: metadata.modifiedAt, summary });
      }
      if (!eligible(summary)) return;
      if (searchToken === undefined) return summary;
      const messages = await redact(
        projectEntries(entries, results), searchToken, new NativeSemanticTaskStore(session),
      );
      return withSearchText(summary, messages);
    }, metadata);
  };
}

export function createQueryLogReader(
  config: AgentServiceConfig,
  host: HarnessHost,
  store: NativeSessionStore,
  redact: Redact,
  legacySafe: (messages: ProjectedMessage[]) => ProjectedMessage[],
) {
  const read = async (
    actor: BackendUser,
    id: string,
    token: string,
  ): Promise<LogSession | undefined> => {
    const native = await host.readAuditSession(actor, id, async (session, owner) => {
      const { entries, results, metas, requests } = await readLogRecords(session);
      const messages = await redact(
        projectEntries(entries, results),
        token,
        new NativeSemanticTaskStore(session),
      );
      const rounds = projectLogRounds(entries, messages, metas, results, requests, canReadAllLogs(actor));
      return {
        owner: owner ?? await localAuditOwner(session, actor),
        session_id: id,
        title: (await session.getName(BACKGROUND_CONTEXT)) ?? "问数会话",
        created_at: session.metadata.createdAt,
        last_active_at: lastActivity(session.metadata.createdAt, rounds),
        rounds,
        legacy: false,
      };
    });
    if (native || store.cluster) return native;
    const legacy = getLegacySession(config.dataDir, actor.id, id);
    if (!legacy) return undefined;
    const messages = await redact(legacySafe(projectLegacyMessages(legacy)), token);
    return {
      ...legacyHeader(actor, legacy),
      rounds: projectLogRounds([], messages),
    };
  };
  return read;
}
export type QueryLogReader = ReturnType<typeof createQueryLogReader>;

export function createQueryLogRoutes(
  config: AgentServiceConfig, host: HarnessHost, store: NativeSessionStore,
  redact: Redact, legacySafe: (messages: ProjectedMessage[]) => ProjectedMessage[], evaluations?: EvaluationService,
) {
  const app = new Hono<{ Variables: Variables }>();
  app.use("*", async (c, next) => {
    if (!hasModule(c.get("user"), "query-runs"))
      return c.json({ detail: "未获得问数日志权限" }, 403);
    await next();
    console.info(JSON.stringify({
      event: "query_log_audit_access",
      actor_id: c.get("user").id,
      action: c.req.param("id") ? "read" : "list",
      session_id: c.req.param("id") ?? null,
      http_status: c.res.status,
      timings_ms: { auth_ms: c.get("authMs"), total_ms: Math.round(performance.now() - c.get("startedAt")) },
      at: new Date().toISOString(),
    }));
  });
  const read = createQueryLogReader(config, host, store, redact, legacySafe);
  const summaryFor = localLogSummaries(host, redact);
  const readDiagnostics = createDiagnosticReader(host, store, true);
  app.get("/", async (c) => {
    const page = Number(c.req.query("page") ?? 1),
      size = Number(c.req.query("page_size") ?? 10);
    const range = c.req.query("range") ?? "7d",
      search = c.req.query("search") ?? "";
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      !Number.isInteger(size) ||
      size < 1 ||
      size > 100 ||
      !["today", "7d", "all"].includes(range) ||
      search.length > 4000
    )
      return c.json({ detail: "日志筛选参数无效" }, 400);
    const actor = c.get("user"),
      token = c.get("token");
    const ownerFilter = {org_code: c.req.query("org_code"), user_id: c.req.query("user_id"),
      org_search: c.req.query("org_search"), user_search: c.req.query("user_search")};
    const state = c.req.query("status") ?? "all";
    if (Object.values(ownerFilter).some(v => v && v.length > 255) || !["all","success","failed","cancelled","running","waiting_user","unknown"].includes(state)) return c.json({detail:"日志筛选参数无效"},400);
    const now = Date.now();
    const since = auditSince(range, now);
    const errors = c.req.query("errors_only") === "true";
    const order = c.req.query("order") ?? "desc";
    if (!["asc", "desc"].includes(order)) return c.json({ detail: "排序参数无效" }, 400);
    const anomaliesOnly = c.req.query("anomalies_only") === "true";
    const withAnomalies = anomaliesOnly || c.req.query("include_anomalies") === "true";

    // 默认仅补齐当前页的异常标记。只有显式按异常筛选时才在分页前核对候选会话。
    const counts = new Map<string, number>();
    const listed = new Map<string, JsonlSessionMetadata>();
    async function countAnomalies(items: { session_id: string; legacy?: boolean }[]) {
      if (!withAnomalies) return;
      for (const { session_id: id, legacy } of items) {
        if (counts.has(id)) continue;
        const diagnostic = legacy ? undefined : await readDiagnostics(actor, id, listed.get(id));
        counts.set(id, diagnostic?.records.filter(r => r.started_at >= since && diagnosticExecutionAnomaly(r)).length ?? 0);
      }
    }
    function marker(id: string) {
      return withAnomalies ? { anomaly_count: counts.get(id) } : {};
    }
    if (store.cluster) {
      let items = (await auditCatalog(store.cluster.database, actor)).filter(item => item.round_count && item.last_active_at >= since);
      if (evaluations) {
        const excluded = new Set<string>();
        for (const owner of new Set(items.map(item=>item.owner.user_id)))
          for (const id of await evaluations.listSessionIds(owner)) excluded.add(id);
        items=items.filter(item=>!excluded.has(item.session_id));
      }
      if (errors) items = items.filter(item => item.failed_count > 0);
      if (state !== "all") items = items.filter(item => item.status === state);
      // 内容搜索由 SQL 先筛候选；只对命中会话读取和重新授权正文，避免列表全量打开历史。
      const verified = new Map<string, LogSession>();
      if (search.trim()) {
        const encoded = JSON.stringify(search.trim().toLowerCase()).slice(1,-1).replace(/[!%_]/gu,ch=>"!"+ch);
        const ids = new Set<string>();
        for(let offset=0;offset<items.length;offset+=100){
          const batch=items.slice(offset,offset+100);
          const hits=await store.cluster.database.query(`SELECT DISTINCT s.session_id FROM agent_sessions s WHERE s.deleted = 0
            AND s.session_id IN (${batch.map(()=>"?").join(",")}) AND (LOWER(s.title) LIKE ? ESCAPE '!' OR EXISTS
            (SELECT 1 FROM agent_session_records r WHERE r.session_id = s.session_id AND LOWER(r.data_json) LIKE ? ESCAPE '!'))`, [...batch.map(i=>i.session_id), `%${encoded}%`, `%${encoded}%`]);
          for(const row of hits)ids.add(String(row.session_id));
        }
        const query = search.trim().toLowerCase();
        for (const item of items.filter(item=>ids.has(item.session_id))) {
          const session = await read(actor,item.session_id,token);
          if (session && [session.title,...session.rounds.flatMap(r=>[r.question,...r.answers])].some(text=>text.toLowerCase().includes(query))) verified.set(item.session_id,session);
        }
        items = items.filter(item=>verified.has(item.session_id));
      }
      const facets = auditFacets(items,ownerFilter);
      let selected = items.filter(item => matchesOwner(item.owner, ownerFilter)).sort(byActivity(order));
      if (anomaliesOnly) {
        await countAnomalies(selected);
        selected = selected.filter(item => item.failed_count || counts.get(item.session_id));
      }
      const selectedPage = Math.min(page,Math.max(1,Math.ceil(selected.length/size)));
      const pageItems = selected.slice((selectedPage - 1) * size, selectedPage * size);
      await countAnomalies(pageItems);
      return c.json({items:pageItems.map(({rounds,...item})=>{void rounds;return {...item, ...marker(item.session_id),
        last_question: verified.get(item.session_id)?.rounds.at(-1)?.question ?? item.last_question,
        matched_text: verified.get(item.session_id)?.rounds.flatMap(r=>[r.question,...r.answers]).find(t=>t.toLowerCase().includes(search.trim().toLowerCase())) ?? null,
        legacy:false}}),total:selected.length,page:selectedPage,page_size:size,facets,scope:auditScope(actor),
        stats: logStats(selected) });
    }
    const excluded = new Set((await evaluations?.listSessionIds(actor.id)) ?? []);
    const files = (await store.list(actor.id)).filter(file => !excluded.has(file.id));
    if (withAnomalies) for (const file of files) listed.set(file.id, file);
    const sessions: ListSession[] = [];
    const searching = Boolean(search.trim());
    const owners = new Map<string, { owner: AuditOwner }>();
    const eligible = (item: ListSession) => {
      if (!inRange(item, since, errors) || (state !== "all" && item.rounds.at(-1)?.status !== state)) return false;
      if (item.owner) owners.set(item.session_id, { owner: item.owner });
      return !item.owner || matchesOwner(item.owner, ownerFilter);
    };
    // 时间、状态和归属先筛摘要。只有全文搜索需要读取并按当前权限复核回答。
    for (let offset = 0; offset < files.length; offset += 4) {
      const batch = await Promise.all(files.slice(offset, offset + 4).map(file =>
        summaryFor(actor, file, eligible, searching ? token : undefined),
      ));
      for (const item of batch) if (item) sessions.push(item);
    }
    const nativeIds = new Set(files.map(file => file.id));
    for (const legacy of listLegacySessions(config.dataDir, actor.id)) {
      if (excluded.has(legacy.id) || nativeIds.has(legacy.id) || legacy.lastActiveAt < since) continue;
      const header = legacyHeader(actor, legacy);
      const rounds: ListRound[] = projectLegacyMessages(legacy, true).map(message => ({
        question: message.role === "user" ? message.text : "", status: "unknown", duration_ms: null,
      }));
      const summary = { ...header, rounds };
      if (!eligible(summary)) continue;
      if (!searching) sessions.push(summary);
      else {
        const messages = await redact(legacySafe(projectLegacyMessages(legacy)), token);
        sessions.push(withSearchText(summary, messages));
      }
    }
    if (anomaliesOnly) await countAnomalies(sessions);
    const selected = anomaliesOnly
      ? sessions.filter(item => counts.get(item.session_id) || item.rounds.some(r => r.status === "failed"))
      : sessions;
    const result = filterLogSessions(selected, { search, range, errors, page, pageSize: size, order }, now);
    await countAnomalies(result.items);
    return c.json({ ...result, scope: "personal", items: result.items.map(item => ({ ...item, ...marker(item.session_id) })),
      ...(canReadAllLogs(actor) ? { facets: auditFacets([...owners.values()], ownerFilter) } : {}) });
  });
  async function authorizedLog(actor: BackendUser, id:string, token:string) {
    const ownerRows = store.cluster?await auditSessionRows(store.cluster.database,actor,id):[];
    const ownerId = ownerRows[0]?.owner_user_id;
    if ((await evaluations?.listSessionIds(typeof ownerId==="string"?ownerId:actor.id))?.includes(id))
      return undefined;
    return read(actor,id,token);
  }
  app.on(["GET","POST"],"/:id/regression/:round",async c=>{
    c.header("Cache-Control","no-store");
    const actor=c.get("user");
    if (!hasModule(actor, "evaluations")) return c.json({detail:"未获得测评中心权限"},403);
    if(!evaluations) return c.json({detail:"测评服务暂不可用"},503);
    try {
      const session=await authorizedLog(actor,c.req.param("id"),c.get("token"));
      if(!session || (!canReadAllLogs(actor) && session.owner?.user_id!==actor.id))
        return c.json({detail:"会话日志不存在"},404);
      const preview=regressionPreview(session,c.req.param("round"));
      if(c.req.method==="GET") return c.json(preview);
      if(Number(c.req.header("content-length"))>65536) return c.json({detail:"请求过大"},400);
      const text = await c.req.text();
      if (Buffer.byteLength(text)>65536) return c.json({detail:"请求过大"},400);
      let parsed:unknown;
      try {parsed=JSON.parse(text);} catch {return c.json({detail:"请求不是有效 JSON"},400);}
      const body=evaluationRecord(parsed);
      const group=regressionGroup(preview,body);
      if(body.dataset_id===undefined) {
        const name=regressionName(body.name);
        const created=await evaluations.createDataset(actor.id,{name,description:"问数日志脱敏回归题",groups:[group]});
        return c.json({id:created.id,version:created.version},201);
      }
      const id=evaluationIdentity(body.dataset_id);
      const version=evaluationVersion(body.version);
      const existing=(await evaluations.listDatasets(actor.id)).find(d=>d.id===id);
      if(!existing) return c.json({detail:"问题集不存在"},404);
      if(existing.version!==version) return c.json({detail:"问题集版本已变化，请刷新重试"},409);
      if(existing.execution_mode==="offline") return c.json({detail:"仅限离线的问题集不能追加问数日志"},409);
      if(existing.groups.some(g=>g.id===group.id)) return c.json({detail:"该组问题已在回归集中"},409);
      const saved=await evaluations.updateDataset(actor.id,id,version,{...existing,groups:[...existing.groups,group]});
      return c.json({id:saved.id,version:saved.version});
    } catch(error) {
      if(error instanceof EvaluationError) return c.json({detail:error.message},error.status);
      throw error;
    }
  });
  app.get("/:id", async (c) => {
    c.header("Cache-Control","no-store");
    const session = await authorizedLog(c.get("user"),c.req.param("id"),c.get("token"));
    return session ? c.json(session) : c.json({ detail: "会话日志不存在" }, 404);
  });
  return app;
}
