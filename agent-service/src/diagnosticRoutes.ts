import { BACKGROUND_CONTEXT, value } from "@earendil-works/pi-agent-core";
import { Hono } from "hono";
import type { BackendUser } from "./backendClient.js";
import type { HarnessHost, RequestAssociation } from "./harnessHost.js";
import type { NativeSessionStore } from "./nativeSessions.js";
import type { SqlRow } from "./sessionDatabase.js";
import { diagnosticAssessment, diagnosticLabel, importantDiagnosticEvents } from "./diagnosticPresentation.js";
import {
  DIAGNOSTIC_NAMESPACE,
  diagnosticAddress,
  type InquiryDiagnostic,
} from "./inquiryDiagnostics.js";

const PAGE_SIZE = 20;
const ROUND_LIMIT = 100;
const MAX_EXPORT_BYTES = 10 * 1024 * 1024;
const validId = (id: string) => /^[A-Za-z0-9_.:-]{1,160}$/u.test(id);
const textValue = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;
const likePattern = (value: string) => `%${value.replace(/[!%_]/gu, character => "!" + character)}%`;
const includesText = (value: string | null | undefined, search: string) =>
  value?.toLowerCase().includes(search.toLowerCase()) === true;
const statuses = ["all", "anomaly", "failed", "recovered", "normal"];
function matchesStatus(record: InquiryDiagnostic, status: string) {
  const failed = ["failed", "unknown"].includes(record.outcome) || record.delivery_result?.status === "no_answer";
  return (
    status === "all" ||
    (status === "anomaly" && record.has_anomaly) ||
    (status === "failed" && failed) ||
    (status === "recovered" &&
      record.has_anomaly &&
      !failed && record.delivery_status !== "partial" &&
      record.capture_status === "finalized") ||
    (status === "normal" && !record.has_anomaly)
  );
}
export const canReadDiagnostics = (user: BackendUser) =>
  user.role_code === "SYSTEM_ADMIN" && user.can_query_all_organizations === true;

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
      return record;
  } catch {
    /* 旧版本或损坏记录不作为诊断事实。 */
  }
}

function summarize(record: InquiryDiagnostic) {
  const { events, ...summary } = record;
  void events;
  return {...summary, assessment: diagnosticAssessment(record)};
}

export function diagnosticText(records: InquiryDiagnostic[]): string {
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
    lines.push("", "完整诊断附录（JSON，含全部原始事件）", JSON.stringify(record));
    lines.push("", "────────────────────────────────", "");
  }
  lines.push("诊断仅包含应用侧已观测事件；供应商内部执行情况需通过上游请求编号关联核查。");
  return lines.join("\n");
}

/** 诊断读取独立于业务历史授权，不打开其他用户会话或取得写租约。 */
export function createDiagnosticRoutes(host: HarnessHost, store: NativeSessionStore) {
  const app = new Hono<{ Variables: { user: BackendUser } }>();
  app.use("*", async (c, next) => {
    if (!canReadDiagnostics(c.get("user")))
      return c.json({ detail: "需要全行系统管理员权限" }, 403);
    c.header("Cache-Control", "no-store");
    await next();
    const parts = c.req.path.split("/").filter(Boolean);
    const at = parts.indexOf("diagnostics");
    const sessionId = parts[at + 1];
    const requestId = parts[at + 3];
    console.info(JSON.stringify({
      event:"inquiry_diagnostic_access",actor_id:c.get("user").id,
      action:parts.at(-1)==="export"?"export":sessionId?"read":"list",
      session_id:sessionId&&validId(sessionId)?sessionId:null,
      request_id:requestId&&validId(requestId)?requestId:null,
      http_status:c.res.status,at:new Date().toISOString(),
    }));
  });
  const read = async (actor: BackendUser, id: string) => {
    if (!validId(id)) return undefined;
    if (store.cluster) {
      const db = store.cluster.database;
      const [session] = await db.query(
        "SELECT s.session_id, s.owner_user_id, s.title, s.created_ms, s.modified_ms, u.username AS owner_username, u.display_name AS owner_display_name FROM agent_sessions s LEFT JOIN app_users u ON u.id = s.owner_user_id WHERE s.session_id = ? AND s.deleted = 0",
        [id],
      );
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
        created_at: Number(session.created_ms),
        last_active_at: Number(session.modified_ms),
        records: diagnostics.slice(0, ROUND_LIMIT).reverse(),
        more: rows.length > ROUND_LIMIT,
      };
    }
    return host.readSession(actor, id, async (session) => {
      const entries = await session.scanValues(
        value<InquiryDiagnostic>(DIAGNOSTIC_NAMESPACE, "round/"),
        BACKGROUND_CONTEXT,
      );
      const diagnostics = entries
        .map((entry) => entry.value)
        .filter((record) => record.schema_version === 1 && record.expires_at > Date.now());
      diagnostics.sort((a, b) => a.started_at - b.started_at);
      return {
        session_id: id,
        owner_user_id: actor.id,
        owner_username: textValue(actor.username),
        owner_display_name: textValue(actor.display_name),
        title: (await session.getName(BACKGROUND_CONTEXT)) ?? "问数会话",
        own: true,
        created_at: session.metadata.createdAt,
        last_active_at: Math.max(
          session.metadata.createdAt,
          ...diagnostics.map((record) => record.started_at),
        ),
        records: diagnostics.slice(-ROUND_LIMIT),
        more: diagnostics.length > ROUND_LIMIT,
      };
    });
  };
  const readRound = async (actor: BackendUser, id: string, requestId: string) => {
    if (store.cluster) {
      const [row] = await store.cluster.database.query(
        "SELECT r.address_key, r.data_json FROM agent_session_records r JOIN agent_sessions s ON s.session_id = r.session_id WHERE s.deleted = 0 AND r.session_id = ? AND r.kind = 'value' AND r.namespace_name = ? AND r.address_key = ?",
        [id, DIAGNOSTIC_NAMESPACE, `round/${requestId}`],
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
      record.expires_at > Date.now()
      ? record
      : undefined;
  };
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
    let ids: string[];
    if (store.cluster) {
      const clauses = ["s.deleted = 0", "s.modified_ms >= ?"],
        parameters: unknown[] = [since];
      if (owner) {
        clauses.push("s.owner_user_id = ?");
        parameters.push(owner);
      }
      if (search) {
        clauses.push("s.session_id = ?");
        parameters.push(search);
      }
      if (cursor) {
        clauses.push("s.session_id > ?");
        parameters.push(cursor);
      }
      if (sessionName) {
        clauses.push("COALESCE(NULLIF(s.title, ''), '问数会话') LIKE ? ESCAPE '!'");
        parameters.push(likePattern(sessionName));
      }
      if (username) {
        clauses.push("(u.username LIKE ? ESCAPE '!' OR u.display_name LIKE ? ESCAPE '!')");
        const pattern = likePattern(username);
        parameters.push(pattern, pattern);
      }
      ids = (
        await store.cluster.database.query(
          `SELECT s.session_id FROM agent_sessions s LEFT JOIN app_users u ON u.id = s.owner_user_id WHERE ${clauses.join(" AND ")} ORDER BY s.session_id LIMIT 21`,
          parameters,
        )
      ).map((row) => String(row.session_id));
    } else {
      ids = [];
      if ((!owner || owner === actor.id) &&
          (!username || includesText(actor.username, username) || includesText(actor.display_name, username))) {
        const candidates = (await store.list(actor.id))
          .filter(item => (!search || item.id === search) && (!cursor || item.id > cursor))
          .sort((a,b) => a.id.localeCompare(b.id));
        for (const item of candidates) {
          if (sessionName && !includesText((await host.sessionTitle(actor.id, item)) ?? "问数会话", sessionName)) continue;
          ids.push(item.id);
          if (ids.length > PAGE_SIZE) break;
        }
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
        anomaly_count: visible.filter((record) => record.has_anomaly).length,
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
    if (!session) return c.json({ detail: "会话不存在" }, 404);
    const { records, ...metadata } = session;
    // 原请求关联仍在但诊断缺失时，只返回请求 ID 和时间，避免跨账号暴露业务正文。
    const known = new Set(records.map((record) => record.request_id));
    let missing: { request_id: string; started_at: number }[];
    if (store.cluster) {
      const rows = await store.cluster.database.query(
        "SELECT address_key, data_json FROM agent_session_records WHERE session_id = ? AND kind = 'value' AND namespace_name = ? AND address_key LIKE 'request/%' ORDER BY seq DESC LIMIT 100",
        [session.session_id, "askmetric"],
      );
      missing = rows.flatMap((row) => {
        try {
          const request_id = String(row.address_key).slice("request/".length);
          const association = (JSON.parse(String(row.data_json)) as { value: RequestAssociation })
            .value;
          return validId(request_id) &&
            !known.has(request_id) &&
            typeof association.createdAt === "number"
            ? [{ request_id, started_at: association.createdAt }]
            : [];
        } catch {
          return [];
        }
      });
    } else {
      missing =
        (await host.readSession(c.get("user"), session.session_id, async (native) =>
          (
            await native.scanValues(
              value<RequestAssociation>("askmetric", "request/"),
              BACKGROUND_CONTEXT,
            )
          ).flatMap((entry) => {
            const request_id = entry.address.key.slice("request/".length);
            return !known.has(request_id)
              ? [{ request_id, started_at: entry.value.createdAt }]
              : [];
          }),
        )) ?? [];
    }
    return c.json({ ...metadata, rounds: records.map(summarize), missing_rounds: missing });
  });
  app.get("/:id/rounds/:requestId", async (c) => {
    const actor = c.get("user"),
      id = c.req.param("id"),
      requestId = c.req.param("requestId");
    if (!validId(id) || !validId(requestId)) return c.json({ detail: "请求标识无效" }, 400);
    const record = await readRound(actor, id, requestId);
    return record ? c.json({...record, assessment: diagnosticAssessment(record)}) : c.json({ detail: "本轮无可用诊断记录" }, 404);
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
    if (!session) return c.json({ detail: "会话不存在" }, 404);
    if (session.more && !ids) return c.json({ detail: "会话超过 100 轮，请按轮次导出" }, 400);
    const records: InquiryDiagnostic[] = ids ? [] : session.records;
    if (ids)
      for (const id of new Set(ids)) {
        const record = await readRound(c.get("user"), session.session_id, id);
        if (record) records.push(record);
      }
    if (!records.length || (ids && records.length !== new Set(ids).size))
      return c.json({ detail: "部分或全部诊断记录不可用" }, 404);
    const body =
      format === "json"
        ? JSON.stringify({ schema_version: 1, session_id: session.session_id,
            records: records.map(record => ({...record, assessment: diagnosticAssessment(record)})) }, null, 2)
        : diagnosticText(records);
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
