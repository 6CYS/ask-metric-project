/** 会话日志是原生账本的只读投影；一条用户消息为一轮，工具任务与模型重试均归属该轮。 */
import {
  BACKGROUND_CONTEXT,
  operationMeta,
  operationResult,
  value,
  type Entry,
  type OperationMeta,
  type OperationResultRecord,
  type StoredValue,
} from "@earendil-works/pi-agent-core";
import { queryLogTrace } from "./queryLogTrace.js";
import { modelUsage } from "./modelUsage.js";
import { Hono } from "hono";
import type { BackendUser } from "./backendClient.js";
import type { AgentServiceConfig } from "./config.js";
import type { EvaluationService } from "./evaluation/service.js";
import type { HarnessHost, RequestAssociation } from "./harnessHost.js";
import { getLegacySession, listLegacySessions, projectLegacyMessages } from "./legacySessions.js";
import type { NativeSessionStore } from "./nativeSessions.js";
import { NativeSemanticTaskStore } from "./semantic-task/store.js";
import { terminalDisplayStatus } from "./executionPresentation.js";
import { deliveryRevisions, regressionGroup, regressionName, regressionPreview, type RevisionNote } from "./logReview.js";
import { EvaluationError, evaluationIdentity, evaluationRecord, evaluationVersion } from "./evaluation/store.js";
import { canReadAllLogs, auditOwner, auditSessionRows, localAuditOwner, type AuditOwner } from "./auditOwnership.js";
import { auditCatalog, auditFacets, auditSince, matchesOwner } from "./auditCatalog.js";
import { projectEntries, type ProjectedMessage } from "./sessionProjection.js";
import {
  MODEL_DEADLINE_EXCEEDED,
  MODEL_FIRST_RESPONSE_TIMEOUT,
  MODEL_STREAM_IDLE_EXCEEDED,
} from "./models.js";

export type LogStatus = "success" | "failed" | "cancelled" | "waiting_user" | "running" | "unknown";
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
type Variables = { user: BackendUser; token: string };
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

/** 请求和 operation 按稳定 ID 关联；失败后的下一条提问仍是一轮独立对话。 */
export function projectLogRounds(
  entries: Entry[],
  messages: ProjectedMessage[],
  metas: OperationMeta[] = [],
  results: OperationResultRecord[] = [],
  requests: StoredValue<RequestAssociation>[] = [],
  includeRevisions = false,
): LogRound[] {
  const rawTurns: Entry[][] = [];
  for (const entry of entries) {
    if (entry.type === "message" && entry.message.role === "user") rawTurns.push([]);
    rawTurns.at(-1)?.push(entry);
  }
  const visibleTurns: ProjectedMessage[][] = [];
  for (const message of messages) {
    if (message.role === "user") visibleTurns.push([]);
    visibleTurns.at(-1)?.push(message);
  }
  return visibleTurns.map((visible, index) => {
    const user = visible.find((message) => message.role === "user");
    const raw = rawTurns.find((turn) => turn.some((entry) => entry.id === user?.entry_id)) ?? [];
    const prompt = raw[0];
    // 只标记纯文本无法重放的点击，选项标识和原始入参均不对外投影。
    const structured = prompt?.type === "message" && prompt.message.role === "user" &&
      ("clickAnswers" in prompt.message || "displayText" in prompt.message);
    const operationId = operationFor(raw, metas, results);
    const result = results.find((result) => result.operationId === operationId);
    const request = requests.find((request) => request.value.operationId === operationId);
    const receipt = receiptContext(visible);
    const answers = [...new Set(visible.flatMap((message) =>
      message.role === "assistant" && message.text.trim() ? [message.text] : [],
    ))];
    const assistants = raw.filter(
      (entry) => entry.type === "message" && entry.message.role === "assistant",
    );
    const lastAssistant = assistants.at(-1);
    const publicError = visible.some((message) => message.role === "assistant" && message.error);
    // 原生 operation 终态优先。中间工具错误、缺数和正文均不是整轮终态。
    // 旧轮次仅有 operation ID 时不能证明仍在运行，保持“未记录”。
    const execution = request?.value.execution;
    const status: LogStatus = result ? terminalDisplayStatus(result.status)
      : execution?.capture_complete && execution.ended_at === null ? "running" : "unknown";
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
    const startedAt = result?.startedAt ?? request?.value.createdAt ?? user?.timestamp ?? null;
    const endedAt = result?.endedAt ?? null;
    const elapsed =
      duration(timings?.drive_total) ??
      (startedAt !== null && endedAt !== null ? duration(endedAt - startedAt) : null);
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
    const trace = !receipt.restricted && operationId && request && user?.role === "user" &&
      (!user.request_id || request.address.key === "request/" + user.request_id)
      ? queryLogTrace(visible, operationId) : undefined;
    const revisions=trace && includeRevisions && user?.role==="user" && user.request_id && status==="success"
      ? deliveryRevisions(raw,visible) : [];
    return {
      ...(structured ? {structured_input:true} : {}),
      id: user?.entry_id ?? `legacy-${index}`,
      number: index + 1,
      question: user?.role === "user" ? user.text : "",
      answers,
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

export function filterLogSessions(
  sessions: LogSession[],
  options: { search: string; range: string; errors: boolean; page: number; pageSize: number },
  now = Date.now(),
) {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const today = Date.parse(`${day}T00:00:00+08:00`);
  const since =
    options.range === "today" ? today : options.range === "7d" ? today - 6 * 86400_000 : 0;
  const query = options.search.trim().toLocaleLowerCase();
  const filtered = sessions
    .filter((session) => session.rounds.length && session.last_active_at >= since)
    .filter(
      (session) => !options.errors || session.rounds.some((round) => round.status === "failed"),
    )
    .filter(
      (session) =>
        !query ||
        [
          session.title,
          ...session.rounds.flatMap((round) => [round.question, ...round.answers]),
        ].some((text) => text.toLocaleLowerCase().includes(query)),
    )
    .sort(
      (left, right) =>
        right.last_active_at - left.last_active_at ||
        left.session_id.localeCompare(right.session_id),
    );
  const rounds = filtered.flatMap((session) => session.rounds),
    measured = rounds.filter((round) => round.duration_ms !== null);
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
              .flatMap((round) => [round.question, ...round.answers])
              .find((text) => text.toLocaleLowerCase().includes(query)) ?? null)
          : null,
      };
    }),
    total: filtered.length,
    page,
    page_size: options.pageSize,
    stats: {
      sessions: filtered.length,
      rounds: rounds.length,
      failed_rounds: rounds.filter((round) => round.status === "failed").length,
      average_duration_ms: measured.length
        ? measured.reduce((sum, round) => sum + (round.duration_ms ?? 0), 0) / measured.length
        : null,
    },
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
    const ownRows = store.cluster ? await auditSessionRows(store.cluster.database, actor, id) : [];
    if (store.cluster && !ownRows.length) return undefined;
    const native = await host.readAuditSession(actor, id, async (session) => {
      const entries = await session.findEntries({ order: "asc" }, BACKGROUND_CONTEXT);
      const results = (await session.scanValues(operationResult(""), BACKGROUND_CONTEXT)).map(
        (record) => record.value,
      );
      const metas = (await session.scanValues(operationMeta(""), BACKGROUND_CONTEXT)).map(
        (record) => record.value,
      );
      const requests = await session.scanValues(
        value<RequestAssociation>("askmetric", "request/"),
        BACKGROUND_CONTEXT,
      );
      const messages = await redact(
        projectEntries(entries, results),
        token,
        new NativeSemanticTaskStore(session),
      );
      const rounds = projectLogRounds(entries, messages, metas, results, requests, canReadAllLogs(actor));
      return {
        owner: ownRows[0] ? auditOwner(ownRows[0]) : await localAuditOwner(session, actor),
        session_id: id,
        title: (await session.getName(BACKGROUND_CONTEXT)) ?? "问数会话",
        created_at: session.metadata.createdAt,
        last_active_at: Math.max(
          session.metadata.createdAt,
          ...rounds.flatMap((round) => [
            round.started_at ?? 0,
            round.ended_at ?? round.started_at ?? 0,
          ]),
        ),
        rounds,
        legacy: false,
      };
    });
    if (native || store.cluster) return native;
    const legacy = getLegacySession(config.dataDir, actor.id, id);
    if (!legacy) return undefined;
    const messages = await redact(legacySafe(projectLegacyMessages(legacy)), token);
    return {
      owner: auditOwner({owner_user_id: actor.id, owner_username: actor.username, owner_display_name: actor.display_name, owner_org_code: actor.org_code, owner_org_name: actor.org_name}),
      session_id: id,
      title: legacy.title,
      created_at: legacy.createdAt,
      last_active_at: legacy.lastActiveAt,
      rounds: projectLogRounds([], messages),
      legacy: true,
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
  app.use("*",async(c,next)=>{
    await next();
    if(c.get("user").role_code==="SYSTEM_ADMIN")console.info(JSON.stringify({event:"query_log_audit_access",actor_id:c.get("user").id,
      action:c.req.param("id")?"read":"list",session_id:c.req.param("id")??null,http_status:c.res.status,at:new Date().toISOString()}));
  });
  const read = createQueryLogReader(config, host, store, redact, legacySafe);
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
    if (store.cluster) {
      let items = (await auditCatalog(store.cluster.database, actor)).filter(item => item.round_count && item.last_active_at >= auditSince(range));
      if (evaluations) {
        const excluded = new Set<string>();
        for (const owner of new Set(items.map(item=>item.owner.user_id)))
          for (const id of await evaluations.listSessionIds(owner)) excluded.add(id);
        items=items.filter(item=>!excluded.has(item.session_id));
      }
      if (c.req.query("errors_only") === "true") items = items.filter(item => item.failed_count > 0);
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
      const selected = items.filter(item=>matchesOwner(item.owner,ownerFilter)).sort((a,b)=>b.last_active_at-a.last_active_at || a.session_id.localeCompare(b.session_id));
      const measured = selected.flatMap(i=>i.rounds).filter(r=>r.duration_ms !== null);
      const selectedPage = Math.min(page,Math.max(1,Math.ceil(selected.length/size)));
      return c.json({items:selected.slice((selectedPage-1)*size,selectedPage*size).map(({rounds,...item})=>{void rounds;return {...item,
        last_question: verified.get(item.session_id)?.rounds.at(-1)?.question ?? item.last_question,
        matched_text: verified.get(item.session_id)?.rounds.flatMap(r=>[r.question,...r.answers]).find(t=>t.toLowerCase().includes(search.trim().toLowerCase())) ?? null,
        legacy:false}}),total:selected.length,page:selectedPage,page_size:size,facets,
        stats:{sessions:selected.length,rounds:selected.reduce((s,i)=>s+i.round_count,0),failed_rounds:selected.reduce((s,i)=>s+i.failed_count,0),
          average_duration_ms:measured.length?measured.reduce((s,r)=>s+(r.duration_ms??0),0)/measured.length:null}});
    }
    const excluded = new Set((await evaluations?.listSessionIds(actor.id)) ?? []);
    const ids = (await store.list(actor.id)).map((metadata) => metadata.id);
    if (!store.cluster)
      ids.push(...listLegacySessions(config.dataDir, actor.id).map((session) => session.id));
    const sessions: LogSession[] = [];
    // 限制并发打开文件/授权请求；统计先覆盖筛选全集，再做分页。
    for (let offset = 0; offset < ids.length; offset += 4) {
      const batch = await Promise.all(
        ids
          .slice(offset, offset + 4)
          .filter((id) => !excluded.has(id))
          .map((id) => read(actor, id, token)),
      );
      for (const session of batch) if (session && (!session.owner || matchesOwner(session.owner,ownerFilter)) && (state==="all"||session.rounds.at(-1)?.status===state)) sessions.push(session);
    }
    return c.json(
      filterLogSessions(sessions, {
        search,
        range,
        errors: c.req.query("errors_only") === "true",
        page,
        pageSize: size,
      }),
    );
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
