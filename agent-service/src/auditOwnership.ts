import { BACKGROUND_CONTEXT, value, type Session } from "@earendil-works/pi-agent-core";
import type { BackendUser } from "./backendClient.js";
import { hasModule } from "./moduleAccess.js";
import type { SessionSql, SqlRow } from "./sessionDatabase.js";

export const auditCreatorAddress = value<CreatorSnapshot>("askmetric.audit.v1", "creator");
export const canReadAllLogs = (actor: BackendUser) =>
  hasModule(actor, "query-runs") && actor.can_query_all_organizations === true;

/** 仅限管理端只读审计。业务取数、修订原稿和个人会话继续使用各自的授权。 */
export function auditScope(actor: BackendUser) {
  if (!hasModule(actor, "query-runs")) return "none";
  if (actor.role_code === "SYSTEM_ADMIN" || canReadAllLogs(actor)) return "platform";
  return actor.can_query_all_organizations === false && actor.org_code?.trim()
    ? "organization"
    : "personal";
}
export interface CreatorSnapshot {
  version: 1;
  user_id: string;
  username: string | null;
  display_name: string | null;
  org_code: string | null;
  org_name: string | null;
  captured_at: number;
}
export interface AuditOwner extends Omit<CreatorSnapshot, "version" | "captured_at"> {
  captured_at: number | null;
  source: "creation_snapshot" | "current_profile" | "missing";
  supplemented_fields: string[];
}
export function creatorSnapshot(actor: BackendUser, createdAt: number): CreatorSnapshot {
  return {
    version: 1,
    user_id: actor.id,
    username: actor.username || null,
    display_name: actor.display_name || null,
    org_code: actor.org_code || null,
    org_name: actor.org_name || null,
    captured_at: createdAt,
  };
}
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
export function readCreator(raw: unknown, ownerId: string): CreatorSnapshot | undefined {
  try {
    const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== "object") return;
    const entry = "value" in parsed ? parsed.value : parsed;
    if (
      !entry ||
      typeof entry !== "object" ||
      !("version" in entry) ||
      entry.version !== 1 ||
      !("user_id" in entry) ||
      entry.user_id !== ownerId
    )
      return;
    const fields = entry as CreatorSnapshot;
    if (!Number.isFinite(fields.captured_at)) return;
    return {
      version: 1,
      user_id: ownerId,
      captured_at: fields.captured_at,
      username: text(fields.username),
      display_name: text(fields.display_name),
      org_code: text(fields.org_code),
      org_name: text(fields.org_name),
    };
  } catch {
    return;
  }
}
export function auditOwner(row: SqlRow): AuditOwner {
  const id = String(row.owner_user_id);
  const snapshot = readCreator(row.creator_json, id);
  const supplemented: string[] = [];
  const pick = (key: "username" | "display_name" | "org_code" | "org_name") => {
    const old = snapshot?.[key];
    if (old) return old;
    // 历史名称不能反向推定正式机构码，也不能配上人员当前所属机构的码。
    if (key === "org_code" && snapshot?.org_name) return null;
    // 已有历史机构码时，不用调岗后的当前机构名称补给旧码。
    const current =
      key === "org_name" && snapshot?.org_code
        ? text(row.snapshot_org_name)
        : text(row["owner_" + key]);
    if (current) supplemented.push(key);
    return current;
  };
  const result = {
    user_id: id,
    username: pick("username"),
    display_name: pick("display_name"),
    org_code: pick("org_code"),
    org_name: pick("org_name"),
  };
  return {
    ...result,
    captured_at: snapshot?.captured_at ?? null,
    source: snapshot ? "creation_snapshot" : supplemented.length ? "current_profile" : "missing",
    supplemented_fields: supplemented,
  };
}

/** 只读取目录和创建快照，不读消息。LEFT JOIN 保留停用、调岗和已删除账号的历史会话。 */
export async function auditSessionRows(
  db: SessionSql,
  actor: BackendUser,
  sessionId?: string,
): Promise<SqlRow[]> {
  const scope = auditScope(actor);
  if (scope === "none") return [];
  const where = ["s.deleted = 0"],
    params: unknown[] = [auditCreatorAddress.namespace, auditCreatorAddress.key];
  if (scope === "personal") {
    where.push("s.owner_user_id = ?");
    params.push(actor.id);
  }
  if (sessionId !== undefined) {
    where.push("s.session_id = ?");
    params.push(sessionId);
  }
  const candidates = await db.query(
    `SELECT s.session_id, s.owner_user_id, s.title, s.created_ms, s.modified_ms, s.current_operation_id,
    u.username AS owner_username, u.display_name AS owner_display_name, u.org_code AS owner_org_code, o.org_name AS owner_org_name,
    r.data_json AS creator_json FROM agent_sessions s
    LEFT JOIN app_users u ON u.id = s.owner_user_id LEFT JOIN org_terms o ON o.org_code = u.org_code
    LEFT JOIN agent_session_records r ON r.session_id = s.session_id AND r.kind = 'value' AND r.namespace_name = ? AND r.address_key = ?
    WHERE ${where.join(" AND ")} ORDER BY s.created_ms, s.session_id`,
    params,
  );
  // 账号可能已经调岗。只有创建时与 owner 一致的快照能授予跨账号访问，
  // 不能把展示用的当前机构、机构名称或前端的筛选值当作授权依据。
  const rows = scope === "organization" ? candidates.filter((row) => {
    const creator = readCreator(row.creator_json, String(row.owner_user_id));
    if (creator?.org_code) return creator.org_code === actor.org_code;
    return row.owner_user_id === actor.id && !row.creator_json;
  }) : candidates;
  // 快照缺机构名称时，按历史正式机构码补目录，不连接到人员当前机构。
  const codes = [
    ...new Set(
      rows.flatMap((row) => {
        const s = readCreator(row.creator_json, String(row.owner_user_id));
        return s?.org_code && !s.org_name ? [s.org_code] : [];
      }),
    ),
  ];
  const names = new Map<string, string>();
  for (let i = 0; i < codes.length; i += 100) {
    const batch = codes.slice(i, i + 100);
    for (const row of await db.query(
      `SELECT org_code, org_name FROM org_terms WHERE org_code IN (${batch.map(() => "?").join(",")})`,
      batch,
    ))
      names.set(String(row.org_code), String(row.org_name));
  }
  return rows.map((row) => ({
    ...row,
    snapshot_org_name: names.get(
      readCreator(row.creator_json, String(row.owner_user_id))?.org_code ?? "",
    ),
  }));
}
export async function localAuditOwner(session: Session, actor: BackendUser): Promise<AuditOwner> {
  const snapshot = (await session.getValue(auditCreatorAddress, BACKGROUND_CONTEXT))?.value;
  return auditOwner({
    owner_user_id: actor.id,
    creator_json: snapshot,
    owner_username: actor.username,
    owner_display_name: actor.display_name,
    owner_org_code: actor.org_code,
    owner_org_name: actor.org_name,
  });
}
