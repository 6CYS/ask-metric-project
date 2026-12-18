import type { BackendUser } from "./backendClient.js";
import { auditOwner, auditSessionRows, type AuditOwner } from "./auditOwnership.js";
import type { SessionSql } from "./sessionDatabase.js";
import { terminalDisplayStatus, type ExecutionDisplayStatus } from "./executionPresentation.js";

export interface AuditCatalogItem {
  session_id: string;
  title: string;
  created_at: number;
  last_active_at: number;
  owner: AuditOwner;
  round_count: number;
  failed_count: number;
  status: ExecutionDisplayStatus;
  last_question: string;
  rounds: {
    operation_id: string;
    request_id: string | null;
    started_at: number;
    duration_ms: number | null;
    status: ExecutionDisplayStatus;
    question: string;
  }[];
}
export interface OwnerFilter {
  org_code?: string | undefined;
  user_id?: string | undefined;
  org_search?: string | undefined;
  user_search?: string | undefined;
}
export function matchesOwner(owner: AuditOwner, filter: OwnerFilter) {
  const includes = (values: (string | null)[], query?: string) =>
    !query || values.some((v) => v?.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    (!filter.org_code || owner.org_code === filter.org_code) &&
    (!filter.user_id || owner.user_id === filter.user_id) &&
    includes([owner.org_code, owner.org_name], filter.org_search) &&
    includes([owner.username, owner.display_name], filter.user_search)
  );
}
export function byActivity(order = "desc") {
  type Activity = { last_active_at: number; session_id: string };
  return (a: Activity, b: Activity) =>
    (order === "asc" ? 1 : -1) * (a.last_active_at - b.last_active_at) ||
    a.session_id.localeCompare(b.session_id);
}

export const auditSince = (range: string, now = Date.now()) => {
  const today = Date.parse(
    new Date(now).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }) + "T00:00:00+08:00",
  );
  return range === "today" ? today : range === "7d" ? today - 6 * 86400000 : 0;
};
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** 列表和详情均优先使用本轮实际驱动耗时，旧记录才由起止时间计算。 */
export function auditDuration(measured: unknown, start: unknown, end: unknown): number | null {
  if (typeof measured === "number" && Number.isFinite(measured) && measured >= 0) return measured;
  if (typeof start !== "number" || typeof end !== "number") return null;
  const elapsed = end - start;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

/** 列表仅扫描目录、请求和 operation 元数据，不打开会话、更不全量投影回答正文。 */
export async function auditCatalog(
  db: SessionSql,
  actor: BackendUser,
  filter: OwnerFilter = {},
): Promise<AuditCatalogItem[]> {
  const rows = (await auditSessionRows(db, actor)).filter((row) =>
    matchesOwner(auditOwner(row), filter),
  );
  const result: AuditCatalogItem[] = [];
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100),
      ids = batch.map((row) => String(row.session_id));
    if (!ids.length) continue;
    const records = await db.query(
      `SELECT session_id, namespace_name, address_key, data_json FROM agent_session_records WHERE session_id IN (${ids.map(() => "?").join(",")}) AND kind = 'value'
      AND (namespace_name IN ('pi.op.meta', 'pi.result') OR (namespace_name = 'askmetric' AND address_key LIKE 'request/%'))`,
      ids,
    );
    // 旧轮次可能没有 request 关联；只读用户条目身份和顺序用于计数，不取正文。
    const users = await db.query(
      `SELECT session_id, record_id, seq FROM agent_session_records WHERE session_id IN (${ids.map(() => "?").join(",")}) AND kind = 'entry' AND JSON_EXTRACT(data_json, '$.message.role') = 'user' ORDER BY seq`,
      ids,
    );
    for (const row of batch) {
      const id = String(row.session_id),
        metas = new Map<string, Record<string, unknown>>(),
        terminals = new Map<string, Record<string, unknown>>(),
        requests = new Map<string, { id: string; value: Record<string, unknown> }>();
      for (const record of records.filter((r) => r.session_id === id)) {
        try {
          const payload = object(object(JSON.parse(String(record.data_json))).value),
            op = payload.operationId;
          if (typeof op !== "string") continue;
          if (record.namespace_name === "pi.op.meta" && object(payload.intent).kind === "run")
            metas.set(op, payload);
          if (record.namespace_name === "pi.result" && payload.kind === "run")
            terminals.set(op, payload);
          if (record.namespace_name === "askmetric")
            requests.set(op, { id: String(record.address_key).slice(8), value: payload });
        } catch {
          /* 损坏元数据不作为可信终态。 */
        }
      }
      const operations = new Set([...metas.keys(), ...terminals.keys(), ...requests.keys()]);
      const sessionUsers = users.filter((u) => u.session_id === id);
      const mappedUsers = new Set<string>();
      const rounds = [...operations]
        .map((op) => {
          const terminal = terminals.get(op),
            request = requests.get(op),
            meta = metas.get(op);
          const start = Number(
            terminal?.startedAt ?? meta?.startedAt ?? request?.value.createdAt ?? row.created_ms,
          );
          const status = terminal
            ? terminalDisplayStatus(String(terminal.status))
            : row.current_operation_id === op
              ? "running"
              : "unknown";
          const elapsed = object(request?.value.timings_ms).drive_total;
          const prompts = object(meta?.intent).promptEntryIds;
          const prompt = sessionUsers.find(
            (u) =>
              Array.isArray(prompts) && prompts.includes(String(u.record_id).replace(/^e:/u, "")),
          );
          if (prompt) mappedUsers.add(String(prompt.record_id));
          return {
            operation_id: op,
            request_id: request?.id ?? null,
            started_at: start,
            order: prompt ? Number(prompt.seq) : Number.MAX_SAFE_INTEGER,
            duration_ms: auditDuration(elapsed, terminal?.startedAt ?? request?.value.createdAt, terminal?.endedAt),
            status,
            question:
              typeof request?.value.originalMessage === "string"
                ? request.value.originalMessage
                : "",
          };
        })
        .sort((a, b) => a.started_at - b.started_at);
      const unassociated = sessionUsers
        .filter((u) => !mappedUsers.has(String(u.record_id)))
        .slice(0, Math.max(0, sessionUsers.length - rounds.length));
      for (const u of unassociated)
        rounds.push({
          operation_id: "",
          request_id: null,
          started_at: Number(row.created_ms),
          order: Number(u.seq),
          duration_ms: null,
          status: "unknown",
          question: "",
        });
      rounds.sort((a, b) => (mappedUsers.size ? a.order - b.order : a.started_at - b.started_at));
      result.push({
        session_id: id,
        title: typeof row.title === "string" && row.title ? row.title : "问数会话",
        created_at: Number(row.created_ms),
        last_active_at: Number(row.modified_ms),
        owner: auditOwner(row),
        round_count: rounds.length,
        failed_count: rounds.filter((r) => r.status === "failed").length,
        status: rounds.at(-1)?.status ?? "unknown",
        last_question: rounds.at(-1)?.question ?? "",
        rounds,
      });
    }
  }
  return result;
}
export function auditFacets(items: { owner: AuditOwner }[], filter: OwnerFilter) {
  const orgs = new Map<string, { value: string; label: string; count: number }>(),
    users = new Map<string, { value: string; label: string; count: number }>();
  for (const item of items) {
    const o = item.owner;
    if (o.org_code && matchesOwner(o, { org_search: filter.org_search })) {
      const entry = orgs.get(o.org_code) ?? {
        value: o.org_code,
        label: `${o.org_name ?? "机构名称未记录"}（${o.org_code}）`,
        count: 0,
      };
      entry.count++;
      orgs.set(o.org_code, entry);
    }
    if (
      (!filter.org_code || filter.org_code === o.org_code) &&
      matchesOwner(o, { user_search: filter.user_search, org_search: filter.org_search })
    ) {
      const entry = users.get(o.user_id) ?? {
        value: o.user_id,
        label: `${o.display_name ?? "姓名未记录"} · ${o.username ?? "账号未记录"}`,
        count: 0,
      };
      entry.count++;
      users.set(o.user_id, entry);
    }
  }
  return {
    organizations: [...orgs.values()],
    users: [...users.values()],
    scope: "exact_organization",
  };
}
