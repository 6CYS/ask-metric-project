import type { Entry } from "@earendil-works/pi-agent-core";
import type { SessionSql } from "./sessionDatabase.js";
import { projectEntries, type ProjectedMessage } from "./sessionProjection.js";

export type HistoryQuestion = { session_id: string; question: string; asked_at: number; turn: number };

export function questionsForSession(id: string, createdAt: number, questions: ProjectedMessage[]): HistoryQuestion[] {
  const items: HistoryQuestion[] = [];
  for (const message of questions) {
    if (message.role !== "user" || !message.text.trim()) continue;
    items.push({ session_id: id, question: message.text, asked_at: message.timestamp ?? createdAt, turn: items.length });
  }
  return items;
}

/** 列表只读本人提问，不按会话逐个锁行、加载工具结果或创建原生执行器。 */
export async function storedQuestions(db: SessionSql, owner: string, excluded: Set<string>): Promise<HistoryQuestion[]> {
  const rows = await db.query(
    `SELECT s.session_id, s.created_ms, o.data_json AS owner_json, r.data_json AS prompt_json
     FROM agent_sessions s
     JOIN agent_session_records o ON o.session_id = s.session_id AND o.kind = 'value'
       AND o.namespace_name = 'askmetric' AND o.address_key = 'owner'
     JOIN agent_session_records r ON r.session_id = s.session_id AND r.kind = 'entry'
     WHERE s.owner_user_id = ? AND s.deleted = 0 AND JSON_EXTRACT(r.data_json, '$.message.role') = 'user'
     ORDER BY s.session_id, r.seq`, [owner],
  );
  const grouped = new Map<string, { created: number; entries: Entry[] }>();
  for (const row of rows) {
    const id = String(row.session_id);
    if (excluded.has(id)) continue;
    const stored = JSON.parse(String(row.owner_json)) as { op?: string; value?: string };
    if (stored.op !== "set" || stored.value !== owner) continue;
    const entry = JSON.parse(String(row.prompt_json)) as Entry;
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const group = grouped.get(id) ?? { created: Number(row.created_ms), entries: [] };
    group.entries.push(entry);
    grouped.set(id, group);
  }
  return [...grouped].flatMap(([id, group]) => questionsForSession(id, group.created, projectEntries(group.entries)));
}
