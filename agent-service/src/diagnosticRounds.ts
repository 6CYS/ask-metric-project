import { auditFacets, auditSince, matchesOwner } from "./auditCatalog.js";
import type { AuditOwner } from "./auditOwnership.js";
import { diagnosticBusinessContext } from "./diagnosticEvidence.js";
import { diagnosticExecutionAnomaly } from "./diagnosticPresentation.js";
import { diagnosticExecutionStatus } from "./executionPresentation.js";
import type { InquiryDiagnostic } from "./inquiryDiagnostics.js";
import type { LogSession } from "./queryLogs.js";

// 仅用于排查列表的提示线，不改变任何模型、工具或查询超时。
const SLOW_MS = 60_000;
const stages = ["model", "tool", "query", "backend", "delivery", "other"];
const kinds = [
  "attention",
  "all",
  "failed",
  "anomaly",
  "slow",
  "partial",
  "no_answer",
  "denied",
  "normal",
];
const statuses = ["all", "success", "failed", "cancelled", "running", "waiting_user", "unknown"];
const accessCodes = new Set([
  "INQUIRY_FORBIDDEN",
  "PERMISSION_DENIED",
  "ORG_SCOPE_FORBIDDEN",
  "EMPTY_AUTHORIZED_SCOPE",
]);
function stageOf(stage: string) {
  const prefix = stage.split(".")[0];
  return prefix && stages.includes(prefix) ? prefix : "other";
}
export function roundSignals(record: InquiryDiagnostic) {
  const status = diagnosticExecutionStatus(record);
  const delivery = record.delivery_result;
  const warnings = record.events.filter((e) => e.outcome === "failed" || e.outcome === "warning");
  const codes = [
    record.error_code,
    record.outcome_error_code,
    ...warnings.flatMap((e) => [e.fields.reason_code, e.fields.error_code]),
  ].filter((x): x is string => typeof x === "string" && Boolean(x));
  // 只有单纯的权限拒绝或用户取消才排除。混合故障保留，不能掩盖先前取数失败。
  const denied =
    codes.length > 0 &&
    codes.every((code) => accessCodes.has(code)) &&
    !warnings.some(
      (e) =>
        e.outcome === "failed" &&
        !["run.end", "delivery.result"].includes(e.event_type) &&
        !e.fields.reason_code &&
        !e.fields.error_code &&
        e.fields.http_status !== 403,
    );
  const cancelled =
    status === "cancelled" &&
    !warnings.some((e) => !["run.end", "request.cancelled"].includes(e.event_type));
  const failed = status === "failed" && !denied;
  const anomaly = !denied && !cancelled && diagnosticExecutionAnomaly(record);
  const slow =
    !denied && !cancelled && record.capture_status === "finalized" && record.duration_ms >= SLOW_MS;
  const partial =
    !denied &&
    !cancelled &&
    delivery?.status === "partial" &&
    (delivery.failed_queries > 0 || delivery.unfinished_queries > 0 || anomaly);
  const noAnswer = !denied && !cancelled && delivery?.status === "no_answer";
  const flags: string[] = [];
  if (failed) flags.push("failed");
  if (partial) flags.push("partial");
  if (noAnswer) flags.push("no_answer");
  if (anomaly) flags.push("anomaly");
  if (slow) flags.push("slow");
  const attention = flags.length > 0;
  if (denied) flags.push("denied");
  if (!attention && !denied && status === "success") flags.push("normal");
  const locations = new Set<string>();
  if (anomaly || failed || partial || noAnswer) {
    if (record.failure_stage) locations.add(stageOf(record.failure_stage));
    for (const event of warnings) locations.add(stageOf(event.event_type));
    if (!locations.size && (partial || noAnswer)) locations.add("delivery");
    if (!locations.size) locations.add("other");
  }
  return { status, flags, attention, stages: [...locations], delivery: delivery?.status ?? null };
}

export function parseRoundFilters(q: Record<string, string>) {
  const {
    range = "7d",
    kind = "attention",
    status = "all",
    stage = "all",
    duration = "0",
    order = "desc",
    search = "",
  } = q;
  const page = Number(q.page ?? 1),
    size = Number(q.page_size ?? 10);
  const owner = {
    org_code: q.org_code,
    user_id: q.user_id,
    org_search: q.org_search,
    user_search: q.user_search,
  };
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > 100 ||
    !["today", "7d", "all"].includes(range) ||
    !kinds.includes(kind) ||
    !statuses.includes(status) ||
    !["all", ...stages].includes(stage) ||
    !["0", "10", "30", "60", "120"].includes(duration) ||
    !["asc", "desc"].includes(order) ||
    search.length > 4000 ||
    Object.values(owner).some((v) => v && v.length > 255)
  )
    return;
  return {
    page,
    size,
    kind,
    stage,
    status,
    order,
    owner,
    minDuration: Number(duration) * 1000,
    search: search.trim().toLowerCase(),
    since: auditSince(range),
  };
}

export interface RoundSource {
  owner: AuditOwner;
  record: InquiryDiagnostic;
}
type Row = ReturnType<typeof roundSignals> & {
  owner: AuditOwner;
  session_id: string;
  request_id: string;
  operation_id: string;
  started_at: number;
  duration_ms: number | null;
  question: string | null;
  round_number: number | null;
};

export async function listDiagnosticRounds(
  source: AsyncIterable<RoundSource>,
  f: NonNullable<ReturnType<typeof parseRoundFilters>>,
  readLog: (id: string) => Promise<LogSession | undefined>,
) {
  const rows: Row[] = [];
  // 会话内批量复用本次重授权结果。列表只保留问题和轮号，不发送业务回答与原始事件。
  async function attachQuestions(items: Row[]) {
    const groups = new Map<string, Row[]>();
    for (const item of items) {
      const group = groups.get(item.session_id) ?? [];
      group.push(item);
      groups.set(item.session_id, group);
    }
    const ids = [...groups.keys()];
    for (let i = 0; i < ids.length; i += 4)
      await Promise.all(
        ids.slice(i, i + 4).map(async (id) => {
          const log = await readLog(id);
          for (const item of groups.get(id) ?? []) {
            if (!item.operation_id) continue;
            const context = diagnosticBusinessContext(log, item);
            item.question = context.question;
            item.round_number = context.round_number;
          }
        }),
      );
  }
  for await (const { owner, record } of source) {
    if (!Number.isFinite(record.started_at) || record.started_at < f.since) continue;
    const signals = roundSignals(record);
    if (
      f.kind === "attention"
        ? !signals.attention
        : f.kind !== "all" && !signals.flags.includes(f.kind)
    )
      continue;
    if (f.stage !== "all" && !signals.stages.includes(f.stage)) continue;
    if (f.status !== "all" && signals.status !== f.status) continue;
    const duration =
      Number.isFinite(record.duration_ms) && record.duration_ms >= 0 ? record.duration_ms : null;
    if (f.minDuration && (duration === null || duration < f.minDuration)) continue;
    rows.push({
      ...signals,
      owner,
      session_id: record.session_id,
      request_id: record.request_id,
      operation_id: record.operation_id,
      started_at: record.started_at,
      duration_ms: duration,
      question: null,
      round_number: null,
    });
  }
  if (f.search) await attachQuestions(rows);
  const matches = f.search
    ? rows.filter(
        (r) =>
          r.request_id.toLowerCase().includes(f.search) ||
          r.question?.toLowerCase().includes(f.search),
      )
    : rows;
  const filtered = matches
    .filter((r) => matchesOwner(r.owner, f.owner))
    .sort(
      (a, b) =>
        (f.order === "asc" ? 1 : -1) * (a.started_at - b.started_at) ||
        a.session_id.localeCompare(b.session_id) ||
        a.request_id.localeCompare(b.request_id),
    );
  const page = Math.min(f.page, Math.max(1, Math.ceil(filtered.length / f.size)));
  const items = filtered.slice((page - 1) * f.size, page * f.size);
  if (!f.search) await attachQuestions(items);
  const count = (kind: string) => filtered.filter((r) => r.flags.includes(kind)).length;
  return {
    items,
    total: filtered.length,
    page,
    page_size: f.size,
    facets: auditFacets(matches, f.owner),
    stats: {
      failed: count("failed"),
      anomalies: count("anomaly"),
      slow: count("slow"),
      sessions: new Set(filtered.map((r) => r.session_id)).size,
      slow_ms: SLOW_MS,
    },
  };
}
