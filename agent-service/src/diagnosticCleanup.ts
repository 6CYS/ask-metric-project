import type { SessionDatabase } from "./sessionDatabase.js";
import { randomUUID } from "node:crypto";
import {
  BACKGROUND_CONTEXT,
  StorageBackedSession,
  deleteValue,
} from "@earendil-works/pi-agent-core";
import { DatabaseSessionStorage, sessionMetadata } from "./databaseSessionStorage.js";
import {
  DIAGNOSTIC_NAMESPACE,
  diagnosticAddress,
  type InquiryDiagnostic,
} from "./inquiryDiagnostics.js";

/** 与原生存储提交使用同一会话行锁，仅处理无活动操作及无有效写租约的会话。 */
export async function cleanupDiagnosticBatch(
  database: SessionDatabase,
  cursor: string,
  limit = 25,
) {
  const sessions = await database.query(
    "SELECT session_id FROM agent_sessions WHERE deleted = 0 AND session_id > ? ORDER BY session_id LIMIT ?",
    [cursor, limit],
  );
  let deleted = 0;
  for (const session of sessions) {
    const id = String(session.session_id);
    deleted += await cleanupDiagnosticSession(database, id);
  }
  return {
    cursor: sessions.length === limit ? String(sessions[sessions.length - 1]!.session_id) : "",
    deleted,
  };
}

export async function cleanupDiagnosticSession(
  database: SessionDatabase,
  id: string,
): Promise<number> {
  const instance = randomUUID();
  const acquired = await database.transaction(async (sql) => {
    const [row] = await sql.query(
      "SELECT * FROM agent_sessions WHERE session_id = ? AND deleted = 0 FOR UPDATE",
      [id],
    );
    if (!row) return undefined;
    const now = await sql.now();
    if (row.current_operation_id || (row.lease_owner && Number(row.lease_until_ms) > now))
      return undefined;
    const records = await sql.query(
      "SELECT record_id, address_key, data_json FROM agent_session_records WHERE session_id = ? AND kind = 'value' AND namespace_name = ? ORDER BY seq ASC LIMIT 100",
      [id, DIAGNOSTIC_NAMESPACE],
    );
    const addresses = [];
    for (const record of records) {
      let item: Partial<InquiryDiagnostic> | undefined;
      try {
        item = (JSON.parse(String(record.data_json)) as { value?: Partial<InquiryDiagnostic> })
          .value;
      } catch {
        continue;
      }
      if (
        item?.schema_version !== 1 ||
        item.session_id !== id ||
        typeof item.request_id !== "string" ||
        record.address_key !== `round/${item.request_id}` ||
        typeof item.expires_at !== "number" ||
        !Number.isFinite(item.expires_at) ||
        item.expires_at > now
      )
        continue;
      addresses.push(diagnosticAddress(item.request_id));
    }
    if (!addresses.length) return undefined;
    const token = Number(row.lease_token) + 1;
    await sql.execute(
      "UPDATE agent_sessions SET lease_owner = ?, lease_token = ?, lease_until_ms = ? WHERE session_id = ?",
      [instance, token, now + 45_000, id],
    );
    return { row, token, addresses };
  });
  if (!acquired) return 0;
  // 使用独立维护租约，避免本节点的宿主缓存与正常问数共用会话句柄。
  const session = new StorageBackedSession(
    sessionMetadata(acquired.row),
    new DatabaseSessionStorage(database, String(acquired.row.owner_user_id), id, {
      instance,
      token: acquired.token,
      lost: false,
    }),
  );
  try {
    await session.mutate(async (tx, context) => {
      await tx.commit(
        acquired.addresses.map((address) => deleteValue(address)),
        context,
      );
    }, BACKGROUND_CONTEXT);
    return acquired.addresses.length;
  } finally {
    try {
      await session.close(BACKGROUND_CONTEXT);
    } finally {
      await database.execute(
        "UPDATE agent_sessions SET lease_owner = NULL, lease_until_ms = 0 WHERE session_id = ? AND lease_owner = ? AND lease_token = ?",
        [id, instance, acquired.token],
      );
    }
  }
}

/** 维护实例低速分页，启动和每日零点十分后开始扫描。 */
export function startDiagnosticCleanup(database: SessionDatabase): () => void {
  let cursor = "",
    lastDay = "",
    running = false,
    scanning = true,
    stopped = false;
  async function tick() {
    if (running || stopped) return;
    const day = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const hourMinute = new Date().toLocaleTimeString("sv-SE", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
    });
    if (!scanning && day !== lastDay && hourMinute >= "00:10") scanning = true;
    if (!scanning) return;
    running = true;
    try {
      const result = await cleanupDiagnosticBatch(database, cursor);
      cursor = result.cursor;
      if (result.deleted)
        console.info(
          JSON.stringify({ event: "inquiry_diagnostic_cleanup", deleted: result.deleted }),
        );
      if (!cursor) {
        scanning = false;
        lastDay = day;
      }
    } catch {
      console.warn(JSON.stringify({ event: "inquiry_diagnostic_cleanup_failed" }));
    } finally {
      running = false;
    }
  }
  const reportFailure = () =>
    console.warn(JSON.stringify({ event: "inquiry_diagnostic_cleanup_failed" }));
  const timer = setInterval(() => {
    tick().catch(reportFailure);
  }, 60_000);
  timer.unref();
  tick().catch(reportFailure);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
