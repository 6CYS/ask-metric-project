import { BACKGROUND_CONTEXT, value, type JsonlSessionMetadata } from "@earendil-works/pi-agent-core";
import { Hono } from "hono";
import type { BackendUser } from "./backendClient.js";
import { hasModule } from "./moduleAccess.js";
import type { HarnessHost, RequestAssociation } from "./harnessHost.js";
import type { NativeSessionStore } from "./nativeSessions.js";
import type { SqlRow } from "./sessionDatabase.js";
import { diagnosticAssessment, diagnosticLabel, importantDiagnosticEvents, diagnosticExecutionAnomaly } from "./diagnosticPresentation.js";
import { diagnosticExecutionStatus } from "./executionPresentation.js";
import { auditOwner, auditSessionRows, localAuditOwner } from "./auditOwnership.js";
import { auditCatalog, auditFacets, matchesOwner, byActivity } from "./auditCatalog.js";
import { diagnosticBusinessContext, diagnosticExplanation, diagnosticSafeValue, type DiagnosticBusinessContext } from "./diagnosticEvidence.js";
import type { QueryLogReader, LogSession } from "./queryLogs.js";
import {
  DIAGNOSTIC_NAMESPACE,
  diagnosticAddress,
  type InquiryDiagnostic,
} from "./inquiryDiagnostics.js";

import {listDiagnosticRounds,parseRoundFilters,roundSignals,type RoundSource} from "./diagnosticRounds.js";
import type {EvaluationService} from "./evaluation/service.js";

const PAGE_SIZE = 20;
const ROUND_LIMIT = 100;
const MAX_EXPORT_BYTES = 10 * 1024 * 1024;
const validId = (id: string) => /^[A-Za-z0-9_.:-]{1,160}$/u.test(id);
const textValue = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;
const includesText = (value: string | null | undefined, search: string) =>
  value?.toLowerCase().includes(search.toLowerCase()) === true;
const statuses = ["all", "anomaly", "failed", "recovered", "normal", "running", "cancelled", "unknown"];
function matchesStatus(record: InquiryDiagnostic, status: string) {
  const execution = diagnosticExecutionStatus(record);
  const anomaly = diagnosticExecutionAnomaly(record);
  return (
    status === "all" ||
    (status === "anomaly" && anomaly) ||
    (status === "failed" && execution === "failed") ||
    (["running", "cancelled", "unknown"].includes(status) && execution === status) ||
    (status === "recovered" &&
      anomaly &&
      execution === "success") ||
    (status === "normal" && !anomaly && execution === "success")
  );
}
export const canReadDiagnostics = (user: BackendUser) => hasModule(user, "query-runs");

function readRecord(row: SqlRow, sessionId: string): InquiryDiagnostic | undefined {
  try {
    const record = (JSON.parse(String(row.data_json)) as { value: InquiryDiagnostic }).value;
    if (
      record.schema_version === 1 &&
      record.session_id === sessionId &&
      row.address_key === `round/${record.request_id}` &&
      validId(record.request_id) &&
      Array.isArray(record.events) &&
      record.expires_at > Date.now()
    )
      return {...record,execution_anomaly:diagnosticExecutionAnomaly(record)};
  } catch {
    /* 旧版本或损坏记录不作为诊断事实。 */
  }
}

function summarize(record: InquiryDiagnostic) {
  const { events, ...summary } = record;
  void events;
  return {...summary, assessment: diagnosticAssessment(record)};
}

export function diagnosticText(records: InquiryDiagnostic[], contexts: Map<string, DiagnosticBusinessContext> = new Map()): string {
  const lines = ["Ask Metric 问数运行诊断", `导出范围：${records.length} 轮`, ""];
  const time = (ms: number | null) => (ms === null ? "未知" : new Date(ms).toISOString());
  const display = (item: unknown) =>
    item === null || item === undefined
      ? "未知"
      : typeof item === "string"
        ? item
        : JSON.stringify(item);
  for (const record of records) {
    lines.push(
      `会话 ID：${record.session_id}`,
      `请求 ID：${record.request_id}`,
      `模型：${record.model_name}`,
      `执行节点：${record.node_id}`,
      `开始时间（UTC）：${time(record.started_at)}`,
      `结束时间（UTC）：${time(record.ended_at)}`,
      `状态：${diagnosticLabel(record)} · 执行终态 ${record.outcome}`,
      `耗时：${record.duration_ms} ms · 模型调用 ${record.summary.model_calls} 次 · 重试 ${record.summary.retries} 次`,
      `其中模型耗时：${record.execution?.model_ms === undefined || record.execution.model_ms === null ? "未记录" : record.execution.model_ms + " ms"}（含实际重试退避，重叠区间不重复累计）`,
      `总 Token：${display(record.summary.total_tokens)}（未知用量调用 ${record.summary.usage_unknown_calls} 次）`,
      `失败阶段：${display(record.failure_stage)}`,
      `错误码：${display(record.error_code)}`,
      `记录完整性：${record.truncated?"已截断":record.capture_status==="checkpoint"?"尚无最终记录":"已保存"} · 警告 ${record.capture_warnings.join("、")||"无"}`,
      "",
    );
    const assessment = diagnosticAssessment(record);
    const context = contexts.get(record.request_id), explanation = diagnosticExplanation(record,context);
    lines.push(`对话轮次：${context?.round_number ? "第 "+context.round_number+" 轮" : "未记录"}`,
      `业务目标（脱敏原问题）：${explanation.business_goal}`, `业务结果：${assessment.delivery_label}`,
      "核验目标与执行来源：" + display(diagnosticSafeValue(context?.trace)),
      "上下文采集摘要：" + display(diagnosticSafeValue(record.context_trace)),
      "必要历史上下文：" + JSON.stringify(context?.history ?? []), "", "流程说明与证据关联");
    for (const issue of explanation.issues) lines.push(issue.location, "已确认事实："+issue.confirmed_fact,
      "预期："+issue.expected,"恢复过程："+issue.recovery,(issue.cause_status==="confirmed_constraint"?"已确认约束：":"待核查原因：")+issue.cause,
      `证据事件 ${issue.event_id}；恢复事件 ${issue.recovery_event_id??"未记录"}`);
    for (const step of explanation.steps) lines.push(`${time(step.at)} ${step.action} · ${step.model_request?.label??""}`,
      `  event=${step.event_id} model_call=${step.model_call_id??"未记录"} tool_call=${step.tool_call_id??"未记录"}`,
      `  关键输入=${display(step.input)}；输出摘要=${JSON.stringify(step.output)}`);
    lines.push("缺失、截断与未采集项："+JSON.stringify(explanation.completeness));
    lines.push("交付情况：" + assessment.delivery, "", "关键异常与证据");
    for (const [index, issue] of assessment.issues.entries()) {
      lines.push(`${index + 1}. ${issue.explanation} · ${issue.code} · ${issue.count} 次`,
        `   ${issue.evidence || "旧记录未采集进一步证据"}`,
        `   event=${issue.event_id} tool_call=${issue.tool_call_id ?? "未知"} model_call=${issue.model_call_id ?? "未知"}`);
    }
    lines.push("", assessment.limitation, "", "关键执行过程（UTC）");
    for (const event of importantDiagnosticEvents(record.events)) {
      lines.push(
        `${time(event.occurred_at)}  ${event.event_type}  ${event.outcome}`,
        `  node=${event.node_id} segment=${event.execution_segment_id} seq=${event.event_seq} event=${event.event_id}`,
      );
      for (const [key, item] of Object.entries(event.fields))
        lines.push(`  ${key}: ${display(item)}`);
    }
    // 附录保留全部技术事件，摘要不取代原始证据。
    lines.push("", "完整诊断附录（JSON，含全部原始事件）", JSON.stringify(diagnosticSafeValue({...record,context,explanation})));
    lines.push("", "────────────────────────────────", "");
  }
  lines.push("诊断仅包含应用侧已观测事件；供应商内部执行情况需通过上游请求编号关联核查。");
  return String(diagnosticSafeValue(lines.join("\n")));
}

/** 仅在诊断权限通过后使用，列表和详情共用同一份未过期记录。 */
export function createDiagnosticReader(host: HarnessHost, store: NativeSessionStore, canReadLog: boolean) {
  return async (actor: BackendUser, id: string, listed?: JsonlSessionMetadata, allRounds = false) => {
    if (!canReadDiagnostics(actor) || !validId(id)) return undefined;
    if (store.cluster) {
      const db = store.cluster.database;
      const [session] = await auditSessionRows(db, actor, id);
      if (!session) return undefined;
      const rows = await db.query(
        "SELECT address_key, data_json FROM agent_session_records WHERE session_id = ? AND kind = 'value' AND namespace_name = ? ORDER BY seq DESC LIMIT 101",
        [id, DIAGNOSTIC_NAMESPACE],
      );
      const diagnostics = rows.flatMap((row) => {
        const record = readRecord(row, id);
        return record ? [record] : [];
      });
      const own = session.owner_user_id === actor.id;
      return {
        session_id: id,
        owner_user_id: String(session.owner_user_id),
        owner_username: textValue(session.owner_username) ?? (own ? textValue(actor.username) : null),
        owner_display_name: textValue(session.owner_display_name) ?? (own ? textValue(actor.display_name) : null),
        title: textValue(session.title) ?? "问数会话",
        own,
        can_read_log: canReadLog,
        owner: auditOwner(session),
        created_at: Number(session.created_ms),
        last_active_at: Number(session.modified_ms),
        // 轮次按实际开始时间排序，后写入的旧轮次恢复记录不能覆盖最新一轮状态。
        records: diagnostics.slice(0, ROUND_LIMIT).reverse().sort((a, b) => a.started_at - b.started_at),
        more: rows.length > ROUND_LIMIT,
      };
    }
    return host.readSession(actor, id, async (session) => {
      const entries = await session.scanValues(
        value<InquiryDiagnostic>(DIAGNOSTIC_NAMESPACE, "round/"),
        BACKGROUND_CONTEXT,
      );
      const diagnostics = entries
        .filter(({value:record,address}) => record?.schema_version === 1 && record.session_id===id &&
            validId(record.request_id) && address.key==="round/"+record.request_id && Array.isArray(record.events) && record.expires_at > Date.now())
        .map(({value:record}) => ({...record,execution_anomaly:diagnosticExecutionAnomaly(record)}));
      diagnostics.sort((a, b) => a.started_at - b.started_at);
      return {
        session_id: id,
        owner_user_id: actor.id,
        owner: await localAuditOwner(session,actor),
        owner_username: textValue(actor.username),
        owner_display_name: textValue(actor.display_name),
        title: (await session.getName(BACKGROUND_CONTEXT)) ?? "问数会话",
        own: true,
        can_read_log: canReadLog,
        created_at: session.metadata.createdAt,
        last_active_at: Math.max(
          session.metadata.createdAt,
          ...diagnostics.map((record) => record.started_at),
        ),
        records: allRounds ? diagnostics : diagnostics.slice(-ROUND_LIMIT),
        more: diagnostics.length > ROUND_LIMIT,
      };
    }, listed);
  };
}

/** 技术诊断独立授权；业务上下文通过只读审计和业务重授权读取，不取得写租约。 */
export function createDiagnosticRoutes(host: HarnessHost, store: NativeSessionStore, readLog?: QueryLogReader, evaluations?: EvaluationService) {
  type Excluded = (owner: string, id: string) => Promise<boolean>;
  const app = new Hono<{ Variables: { user: BackendUser; token: string; excluded: Excluded } }>();
  app.use("*", async (c, next) => {
    if (!canReadDiagnostics(c.get("user")))
      return c.json({ detail: "未获得问数日志权限" }, 403);
    c.header("Cache-Control", "no-store");
    // 只在同一次请求内复用测评会话清单，列表和直接访问详情使用相同规则。
    const exclusions = new Map<string, Set<string>>();
    c.set("excluded", async (owner, id) => {
      if (!evaluations) return false;
      if (!exclusions.has(owner))
        exclusions.set(owner, new Set(await evaluations.listSessionIds(owner)));
      return exclusions.get(owner)?.has(id) ?? false;
    });
    await next();
    const parts = c.req.path.split("/").filter(Boolean);
    const at = parts.indexOf("diagnostics");
    const sessionId = parts[at + 1]==="rounds" && parts[at+2]==="list"? undefined:parts[at + 1];
    const requestId = parts[at + 3];
    console.info(JSON.stringify({
      event:"inquiry_diagnostic_access",actor_id:c.get("user").id,
      action:parts.at(-1)==="export"?"export":sessionId?"read":"list",
      session_id:sessionId&&validId(sessionId)?sessionId:null,
      request_id:requestId&&validId(requestId)?requestId:null,
      http_status:c.res.status,at:new Date().toISOString(),
    }));
  });
  const read = createDiagnosticReader(host, store, Boolean(readLog));
  const readRound = async (actor: BackendUser, id: string, requestId: string, ownerId: string) => {
    if (store.cluster) {
      // 单轮可以独立读取，在取记录时同步核对归属和删除状态。
      const [row] = await store.cluster.database.query(
        `SELECT r.address_key, r.data_json FROM agent_session_records r
         JOIN agent_sessions s ON s.session_id = r.session_id
         WHERE s.deleted = 0 AND s.owner_user_id = ?
           AND r.session_id = ? AND r.kind = 'value' AND r.namespace_name = ? AND r.address_key = ?`,
        [ownerId, id, DIAGNOSTIC_NAMESPACE, `round/${requestId}`],
      );
      return row ? readRecord(row, id) : undefined;
    }
    const record = await host.readSession(
      actor,
      id,
      async (session) =>
        (await session.getValue(diagnosticAddress(requestId), BACKGROUND_CONTEXT))?.value,
    );
    return record &&
      record.schema_version === 1 &&
      record.session_id === id &&
      record.request_id === requestId && Array.isArray(record.events) &&
      record.expires_at > Date.now()
      ? {...record,execution_anomaly:diagnosticExecutionAnomaly(record)}
      : undefined;
  };
  const requestAssociations = async (actor: BackendUser, sessionId: string) => {
    let entries: { request_id: string; started_at: number }[];
    if (store.cluster) {
      const rows = await store.cluster.database.query(
        "SELECT address_key, data_json FROM agent_session_records WHERE session_id = ? AND kind = 'value' AND namespace_name = ? AND address_key LIKE 'request/%' ORDER BY seq DESC LIMIT 101",
        [sessionId, "askmetric"],
      );
      entries = rows.flatMap((row) => {
        try {
          const request_id = String(row.address_key).slice("request/".length);
          const association = (JSON.parse(String(row.data_json)) as { value: RequestAssociation }).value;
          return validId(request_id) && Number.isFinite(association.createdAt)
            ? [{ request_id, started_at: association.createdAt }] : [];
        } catch { return []; }
      });
    } else {
      entries = (await host.readSession(actor, sessionId, async (native) =>
        (await native.scanValues(value<RequestAssociation>("askmetric", "request/"), BACKGROUND_CONTEXT))
          .flatMap((entry) => {
            const request_id = entry.address.key.slice("request/".length);
            return validId(request_id) && Number.isFinite(entry.value.createdAt)
              ? [{request_id, started_at:entry.value.createdAt}] : [];
          }),
      )) ?? [];
      entries.sort((a,b)=>b.started_at-a.started_at);
    }
    return { entries:entries.slice(0,ROUND_LIMIT), truncated:entries.length>ROUND_LIMIT };
  };
  // 列表扫描完整保留期，详情抽屉的最近 100 轮上限不能截断统计。
  async function* roundSource(actor: BackendUser, since: number, excluded: Excluded): AsyncGenerator<RoundSource> {
    if (!store.cluster) {
      for (const file of await store.list(actor.id)) {
        if (await excluded(actor.id, file.id)) continue;
        const session = await read(actor, file.id, file, true);
        if (session) for (const record of session.records) yield { owner: session.owner, record };
      }
      return;
    }
    const db = store.cluster.database;
    const owners = new Map<string, ReturnType<typeof auditOwner>>();
    for (const row of await auditSessionRows(db, actor)) {
      const id = String(row.session_id);
      if (Number(row.modified_ms) < since || (await excluded(String(row.owner_user_id), id)))
        continue;
      owners.set(id, auditOwner(row));
    }
    // 按会话分批，复核未删除与归属条件。按唯一地址续读，避免一次装入所有详细事件。
    const ids = [...owners.keys()];
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      let afterSession = "",
        afterKey = "";
      while (true) {
        const page = await db.query(
          `SELECT r.session_id,r.address_key,r.data_json,s.owner_user_id FROM agent_session_records r
           JOIN agent_sessions s ON s.session_id=r.session_id
           WHERE s.deleted=0 AND r.session_id IN (${batch.map(() => "?").join(",")})
           AND r.kind='value' AND r.namespace_name=? AND r.address_key LIKE 'round/%'
           AND (r.session_id>? OR (r.session_id=? AND r.address_key>?))
           ORDER BY r.session_id,r.address_key LIMIT 100`,
          [
            ...batch,
            DIAGNOSTIC_NAMESPACE,
            afterSession,
            afterSession,
            afterKey,
          ],
        );
        for (const item of page) {
          afterSession = String(item.session_id);
          afterKey = String(item.address_key);
          const owner = owners.get(afterSession),
            record = readRecord(item, afterSession);
          if (record && owner && owner.user_id === item.owner_user_id) yield { owner, record };
        }
        if (page.length < 100) break;
      }
    }
  }
  app.get("/rounds/list", async (c) => {
    const filters = parseRoundFilters(c.req.query());
    if (!filters) return c.json({ detail: "诊断轮次筛选参数无效" }, 400);
    const actor = c.get("user");
    const result = await listDiagnosticRounds(
      roundSource(actor, filters.since, c.get("excluded")),
      filters,
      async (id) => readLog?.(actor, id, c.get("token")),
    );
    return c.json(result);
  });
  app.get("/", async (c) => {
    const actor = c.get("user"),
      owner = c.req.query("user_id") ?? "",
      search = c.req.query("session_id") ?? "",
      sessionName = (c.req.query("session_name") ?? "").trim(),
      username = (c.req.query("username") ?? "").trim(),
      cursor = c.req.query("cursor") ?? "",
      range = c.req.query("range") ?? "7d",
      status = c.req.query("status") ?? "all";
    if (
      [owner, search, cursor].some((item) => item && !validId(item)) ||
      sessionName.length > 255 ||
      username.length > 128 ||
      !["today", "7d", "all"].includes(range) ||
      !statuses.includes(status)
    )
      return c.json({ detail: "诊断筛选参数无效" }, 400);
    const today = Date.parse(
      new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }) + "T00:00:00+08:00",
    );
    const since = range === "all" ? 0 : range === "today" ? today : today - 6 * 86400000;
    const ownerFilter = {org_code:c.req.query("org_code"),user_id:owner||undefined,org_search:c.req.query("org_search"),user_search:username||undefined};
    if (Object.values(ownerFilter).some(v=>v&&v.length>255)) return c.json({detail:"归属筛选参数无效"},400);
    const order = c.req.query("order");
    if (order && !["asc", "desc"].includes(order)) return c.json({ detail: "排序参数无效" }, 400);
    const anomaliesOnly = c.req.query("anomalies_only") === "true";
    if (store.cluster || order || anomaliesOnly) {
      const catalog = store.cluster
        ? (await auditCatalog(store.cluster.database, actor))
            .filter(item => item.last_active_at >= since && (!sessionName || includesText(item.title, sessionName)))
            .map(item => ({ id: item.session_id, listed: undefined }))
        : (await store.list(actor.id)).map(listed => ({ id: listed.id, listed }));
      const matches = [];
      for (const { id, listed } of catalog) {
        if (search && id !== search) continue;
        const session = await read(actor, id, listed);
        if (!session || session.last_active_at < since || (sessionName && !includesText(session.title, sessionName)) ||
            await c.get("excluded")(session.owner_user_id, id)) continue;
        const records = session.records.filter(r => r.started_at >= since);
        if ((store.cluster && !records.length) || (status !== "all" && !records.some(r => matchesStatus(r, status)))) continue;
        const anomalyCount = records.filter(diagnosticExecutionAnomaly).length;
        if (anomaliesOnly && !anomalyCount) continue;
        const { records: ignored, ...metadata } = session;
        void ignored;
        matches.push({ ...metadata, round_count: records.length, anomaly_count: anomalyCount,
          latest: records.length ? summarize(records.at(-1)!) : null });
      }
      const facets = auditFacets(matches, ownerFilter);
      const filtered = matches.filter(item => matchesOwner(item.owner, ownerFilter))
        .sort(order ? byActivity(order) : (a, b) => a.session_id.localeCompare(b.session_id));
      // 日期排序后，游标表示上一页末行的位置，不能再按 ID 的大小截断。
      const start = cursor ? filtered.findIndex(item => item.session_id === cursor) + 1 : 0;
      if (cursor && !start) return c.json({detail:"会话列表已变化，请返回第一页"}, 400);
      const items = filtered.slice(start, start + PAGE_SIZE);
      return c.json({ items, total: filtered.length, anomaly_sessions: filtered.filter(item => item.anomaly_count).length,
        next_cursor: start + items.length < filtered.length ? items.at(-1)!.session_id : null,
        facets, shared_storage: Boolean(store.cluster) });
    }
    const ids: string[] = [];
    if ((!owner || owner === actor.id) &&
        (!username || includesText(actor.username, username) || includesText(actor.display_name, username))) {
      const candidates = (await store.list(actor.id))
        .filter(item => (!search || item.id === search) && (!cursor || item.id > cursor))
        .sort((a,b) => a.id.localeCompare(b.id));
      for (const item of candidates) {
        if (await c.get("excluded")(actor.id, item.id)) continue;
        if (sessionName && !includesText((await host.sessionTitle(actor.id, item)) ?? "问数会话", sessionName)) continue;
        ids.push(item.id);
      }
    }
    const items = [];
    for (const id of ids.slice(0, PAGE_SIZE)) {
      const session = await read(actor, id);
      if (!session || session.last_active_at < since) continue;
      const { records, ...metadata } = session;
      const visible = records.filter((record) => record.started_at >= since);
      if (status !== "all" && !visible.some((record) => matchesStatus(record, status))) continue;
      items.push({
        ...metadata,
        round_count: visible.length,
        anomaly_count: visible.filter(diagnosticExecutionAnomaly).length,
        latest: visible.length ? summarize(visible[visible.length - 1]!) : null,
      });
    }
    return c.json({
      items,
      next_cursor: ids.length > PAGE_SIZE ? ids[PAGE_SIZE - 1] : null,
      shared_storage: Boolean(store.cluster),
    });
  });
  app.get("/:id", async (c) => {
    const session = await read(c.get("user"), c.req.param("id"));
    if (!session || await c.get("excluded")(session.owner_user_id, session.session_id))
      return c.json({ detail: "会话不存在" }, 404);
    const { records, ...metadata } = session;
    // 原请求关联仍在但诊断缺失时，只返回请求 ID 和时间，避免跨账号暴露业务正文。
    const known = new Set(records.map((record) => record.request_id));
    const associations = await requestAssociations(c.get("user"),session.session_id);
    const missing = associations.entries.filter(entry=>!known.has(entry.request_id));
    return c.json({ ...metadata, rounds: records.map(summarize), missing_rounds: missing, request_associations_truncated:associations.truncated });
  });
  app.get("/:id/rounds/:requestId", async (c) => {
    const actor = c.get("user"),
      id = c.req.param("id"),
      requestId = c.req.param("requestId");
    if (!validId(id) || !validId(requestId)) return c.json({ detail: "请求标识无效" }, 400);
    const owner = store.cluster
      ? (await auditSessionRows(store.cluster.database, actor, id))[0]?.owner_user_id
      : actor.id;
    if (typeof owner !== "string" || await c.get("excluded")(owner, id))
      return c.json({detail:"本轮无可用诊断记录"},404);
    const record = await readRound(actor, id, requestId, owner);
    if (!record) return c.json({detail:"本轮无可用诊断记录"},404);
    let log: LogSession | undefined;
    try { log = await readLog?.(actor,id,c.get("token")); } catch { /* 业务日志独立授权，诊断仍可检查。 */ }
    const context=diagnosticBusinessContext(log, record);
    return c.json(diagnosticSafeValue({...record, context, signals:roundSignals(record), explanation:diagnosticExplanation(record,context), assessment:diagnosticAssessment(record)}));
  });
  app.get("/:id/export", async (c) => {
    const format = c.req.query("format") ?? "txt",
      raw = c.req.query("requests"),
      ids = raw?.split(",");
    if (
      !["txt", "json"].includes(format) ||
      (ids && (ids.length > ROUND_LIMIT || ids.some((id) => !validId(id))))
    )
      return c.json({ detail: "导出范围或格式无效" }, 400);
    const session = await read(c.get("user"), c.req.param("id"));
    if (!session || await c.get("excluded")(session.owner_user_id, session.session_id))
      return c.json({ detail: "会话不存在" }, 404);
    if (session.more && !ids) return c.json({ detail: "会话超过 100 轮，请按轮次导出" }, 400);
    const records: InquiryDiagnostic[] = ids ? [] : session.records;
    if (ids)
      for (const id of new Set(ids)) {
        const record = await readRound(c.get("user"), session.session_id, id, session.owner_user_id);
        if (record) records.push(record);
      }
    if (!records.length)
      return c.json({ detail: "部分或全部诊断记录不可用" }, 404);
    const associations = await requestAssociations(c.get("user"),session.session_id);
    const selectedIds = new Set(records.map(record=>record.request_id));
    const missingRounds = associations.entries.filter(entry=>(!ids||ids.includes(entry.request_id))&&!selectedIds.has(entry.request_id));
    const missingIds = [...new Set([...(ids??[]).filter(id=>!selectedIds.has(id)),...missingRounds.map(entry=>entry.request_id)])];
    records.sort((a,b)=>a.started_at-b.started_at);
    let log: LogSession | undefined;
    try { log = await readLog?.(c.get("user"),session.session_id,c.get("token")); } catch { /* 未授权或缺失上下文显式标记，不扩大诊断权限。 */ }
    const contexts = new Map(records.map(record=>[record.request_id,diagnosticBusinessContext(log, record)]));
    const body =
      format === "json"
        ? JSON.stringify(diagnosticSafeValue({ schema_version: 2, session_id: session.session_id,owner:"owner" in session?session.owner:null,
            export_scope:{request_ids:records.map(r=>r.request_id),requested_ids:ids??"session",missing_request_ids:missingIds,missing_diagnostic_rounds:missingRounds,
              request_associations_truncated:associations.truncated,association_scan_limit:ROUND_LIMIT,session_records_truncated:session.more,
              context_policy:"previous_two_authorized_rounds",raw_event_scope:"selected_requests",outside_selected_scope:session.records.filter(record=>!selectedIds.has(record.request_id)).length},
            records: records.map(record => ({...record,context:contexts.get(record.request_id),explanation:diagnosticExplanation(record,contexts.get(record.request_id)), assessment: diagnosticAssessment(record)})) }), null, 2)
        : `导出范围内无诊断记录的请求：${missingIds.length?missingIds.join("、"):"无"}\n请求关联检查：最近 ${ROUND_LIMIT} 条${associations.truncated?"，更早关联未展开":"，未截断"}\n` + diagnosticText(records,contexts);
    if (Buffer.byteLength(body) > MAX_EXPORT_BYTES)
      return c.json({ detail: "导出超过 10 MiB，请缩小范围" }, 400);
    c.header(
      "Content-Disposition",
      `attachment; filename="diagnostic-${session.session_id}.${format}"`,
    );
    return c.body(body, 200, {
      "Content-Type":
        format === "json" ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
    });
  });
  return app;
}
