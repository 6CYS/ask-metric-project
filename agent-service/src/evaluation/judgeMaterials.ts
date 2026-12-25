import { businessDate } from "../business-context/resolvers.js";
import { businessEvidences } from "../answerEvidence.js";
import { safeFragment } from "../logReview.js";
import { queryLogTrace } from "../queryLogTrace.js";
import { receiptDelivery } from "../runtime/delivery.js";
import type { ProjectedMessage } from "../sessionProjection.js";
import { reportEvidence, scopeEvidence } from "./judgeDelivery.js";
import type { TurnJudge } from "./scoring.js";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function fragment(value: unknown, limit = 8000) {
  return safeFragment(value, limit, "regression");
}

// 与正式回执用字符串匹配，避免浮点舍入，也不自行换算单位。
function amountKey(value: string, unit: string) {
  return value.replace(/^[+-]/u, "").replace(/(\.\d*?[1-9])0+$|\.0+$/u, "$1") + unit;
}

function answerText(text: string, amounts?: ReadonlySet<string>) {
  if (!amounts?.size) return fragment(text, 16000);
  return safeFragment(text, 16000, "regression", (source, offset, digits) => {
    if (offset && /[\d.]/u.test(source[offset - 1] ?? "")) return false;
    if (!/^\d+$/u.test(digits)) return false;
    const match = /^(\.\d+)?(?:\*\*)?\s*(亿元|万元|元)/u.exec(source.slice(offset + digits.length));
    return !!match?.[2] && amounts.has(amountKey(digits + (match[1] ?? ""), match[2]));
  });
}

// 输入仅来自按本次身份重新授权的投影，按轮核实问题身份，排除中间助手草稿和受限回执。
function dialogue(
  messages: ProjectedMessage[],
  startedAt?: string | null,
  amounts?: ReadonlySet<string>,
) {
  const user = messages[0],
    final = messages.at(-1);
  if (
    user?.role !== "user" ||
    messages.slice(1).some((m) => m.role === "user") ||
    final?.role !== "assistant" ||
    final.error ||
    final.tools.length
  )
    return;
  const prompt = fragment(user.text, 4000),
    answer = answerText(final.text, amounts);
  if (!prompt || !answer) return;
  // 重评沿用原问和每轮前文各自的业务日，不能拿重评日补缺失的时间。
  const timestamp = startedAt ? Date.parse(startedAt) : user.timestamp;
  const date =
    timestamp !== null && Number.isFinite(new Date(timestamp).getTime())
      ? businessDate(new Date(timestamp))
      : undefined;
  return { question: prompt, answer, business_date: date };
}

function texts(value: unknown) {
  return Array.isArray(value) ? value.map((v: unknown) => fragment(v, 512)).filter(Boolean) : [];
}

function rows(value: unknown) {
  return Array.isArray(value) ? value.filter(record) : [];
}

// 只放行正式指标的数值字段。不能把长金额当成个人号码脱敏，也不能把小数转成浮点数。
function numeric(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return typeof value === "string" && /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(value)
    ? value
    : undefined;
}

// 与授权回执逐项对齐，不能过滤空名称后再压缩下标，也不在同一编号的多个候选中猜测。
function organizationNames(source: Record<string, unknown>) {
  const names = new Map<string, string>();
  const { org_codes: codes, org_names: labels } = source;
  if (!Array.isArray(codes) || !Array.isArray(labels) || codes.length !== labels.length)
    return names;
  for (const [index, code] of codes.entries()) {
    const label = fragment(labels[index], 512);
    if (typeof code !== "string" || !code || !label || names.has(code))
      return new Map<string, string>();
    names.set(code, label);
  }
  return names;
}

const factColumns = [
  "metric",
  "org",
  "date",
  "role",
  "base_date",
  "value",
  "display",
  "unit",
  "value_encoding",
  "value_policy",
  "basis",
] as const;

function queryPeriod(source: Record<string, unknown>) {
  return {
    date_selection: fragment(source.date_selection),
    requested_start: fragment(source.requested_start),
    requested_end: fragment(source.requested_end),
    checked_on: fragment(source.checked_on),
  };
}

function sourceFacts(source: Record<string, unknown>, amounts: Set<string>) {
  const names = organizationNames(source);
  const metrics = rows(source.metric_descriptors);
  const descriptors = new Map(metrics.map((metric) => [metric.code, metric]));
  const items = rows(source.evidence_items);
  const atoms = items.length ? items : rows(source.rows);
  const facts: Record<(typeof factColumns)[number], string | number | undefined>[] = [];
  for (const atom of atoms) {
    if (atom.type !== undefined && atom.type !== "fact" && atom.type !== "calculation") continue;
    const descriptor = descriptors.get(atom.metric_code);
    const metric = fragment(atom.metric_name ?? descriptor?.name);
    const raw = numeric(atom.value ?? atom.metric_value);
    const display = fragment(atom.display);
    if (!metric || (raw === undefined && !display)) return;
    const mapped = typeof atom.org_code === "string" ? names.get(atom.org_code) : undefined;
    const org = fragment(atom.org_name) ?? mapped;
    if ((atom.org_code && !org) || (mapped && mapped !== org)) return;
    // 历史原值的倍率与展示标准可能不同。缺少来源倍率和金额基准时不交给模型猜测。
    const policy = atom.value_policy ?? descriptor?.value_policy;
    const encoding =
      policy === "source_raw_v1"
        ? descriptor?.source_value_encoding
        : (atom.value_encoding ?? descriptor?.value_encoding);
    if (
      policy === "source_raw_v1" &&
      encoding !== "ratio" &&
      encoding !== "percent" &&
      !descriptor?.source_amount_base_code
    )
      return;
    const unit = fragment(atom.unit ?? descriptor?.unit);
    if (raw !== undefined && unit && /^(?:元|万元|亿元)$/u.test(unit)) {
      amounts.add(amountKey(String(raw), unit));
    }
    facts.push({
      metric,
      org,
      date: fragment(atom.date ?? atom.stat_date),
      role: fragment(atom.role ?? atom.value_role),
      base_date: fragment(atom.base_date),
      value: raw,
      display,
      unit,
      value_encoding: encoding === "ratio" || encoding === "percent" ? encoding : undefined,
      value_policy: fragment(policy),
      basis: fragment(atom.comparison ?? descriptor?.value_basis),
    });
  }
  const empty = source.row_count === 0;
  if ((!facts.length && !empty) || (facts.length && empty)) return;
  // 排名等大结果按列发送，避免重复键名挤掉机构、期间和比例编码。保留完整行序，不截取部分数据评分。
  const used = factColumns.filter((key) => facts.some((fact) => fact[key] !== undefined));
  return {
    ...queryPeriod(source),
    columns: used,
    facts: facts.map((fact) => used.map((key) => fact[key])),
    ...(empty
      ? {
          row_count: 0,
          metrics: metrics.map((m) => fragment(m.name)).filter(Boolean),
          organizations: texts(source.org_names),
        }
      : {}),
    gaps: texts(source.gaps),
    findings: atoms
      .filter((atom) => atom.judgment_kind)
      .map((atom) => fragment(atom.display))
      .filter(Boolean),
  };
}

// 当前轮与前文都以实际签发的报告引用为准，避免用候选查询的时间替代正式范围。
function reportSources(tools: Extract<ProjectedMessage, { role: "tool" }>[]) {
  const final = tools.at(-1);
  if (!final || final.is_error || !record(final.details)) return;
  const report = final.details;
  if (
    report.kind !== "business_report" ||
    report.status !== "succeeded" ||
    report.answer_origin === "system_status" ||
    !Array.isArray(report.run_refs) ||
    !report.run_refs.length
  )
    return;
  const available = new Map<string, Record<string, unknown>>();
  for (const tool of tools) {
    if (tool.is_error) continue;
    for (const source of businessEvidences(tool.details)) {
      if (
        record(source) &&
        source.kind === "analysis_evidence" &&
        source.status === "succeeded" &&
        typeof source.run_ref === "string"
      )
        available.set(source.run_ref, source);
    }
  }
  const selected = [];
  for (const ref of report.run_refs) {
    const source = typeof ref === "string" ? available.get(ref) : undefined;
    if (!source) return;
    selected.push(source);
  }
  return selected;
}

// 终稿按当前轮次和正式工具回执定位。原始引用只用于关联，不能随模型材料一起发出。
function evidence(messages: ProjectedMessage[], amounts: Set<string>, operation: string) {
  const tools = messages.filter((m) => m.role === "tool");
  const final = tools.at(-1);
  if (
    !final ||
    final.is_error ||
    !record(final.details) ||
    !receiptDelivery({ details: final.details })
  )
    return;
  const report = final.details;
  if (report.kind === "conversation_reply" && report.status === "answered") {
    const scope =
      report.reply_type === "organization_scope" ||
      report.reply_type === "metric_overview" ||
      report.metric_request
        ? scopeEvidence(report, tools, operation)
        : {};
    if (!scope) return;
    return {
      ...scope,
      kind: report.kind,
      reply_type: fragment(report.reply_type),
      missing: texts(report.missing),
      partial: report.partial === true,
    };
  }
  const selected = reportSources(tools);
  if (!selected) return;
  const sources = [];
  for (const source of selected) {
    const facts = sourceFacts(source, amounts);
    if (!facts) return;
    sources.push(facts);
  }
  const delivery = reportEvidence(report, selected, tools, operation);
  if (!delivery) return;
  for (const item of delivery.calculations ?? []) {
    if (item.unit && /^(?:元|万元|亿元)$/u.test(item.unit))
      amounts.add(amountKey(item.value, item.unit));
  }
  return { kind: report.kind, sources, ...delivery };
}

export function buildJudgeMaterials({
  turn,
  messages,
  history,
}: Pick<Parameters<TurnJudge>[0], "turn" | "messages" | "history">) {
  if (
    turn.status !== "completed" ||
    turn.result?.status !== "completed" ||
    turn.result.run_status !== "completed" ||
    turn.result.answer_status !== "ok" ||
    !turn.result.user_entry_id ||
    messages[0]?.entry_id !== turn.result.user_entry_id ||
    !turn.result.operation_id
  )
    return;
  const trace = queryLogTrace(messages, turn.result.operation_id);
  if (!trace) return;
  const amounts = new Set<string>();
  const receipts = evidence(messages, amounts, turn.result.operation_id);
  const current = dialogue(messages, turn.started_at, amounts);
  if (!current) return;
  const expected = fragment(turn.expected),
    criteria = fragment(turn.criteria);
  if (
    !receipts ||
    (!expected && !criteria) ||
    (turn.criteria?.trim() && !criteria) ||
    (turn.expected.trim() && !expected)
  )
    return;
  const context = [];
  for (const prior of history) {
    const previous = dialogue(prior.messages, prior.started_at);
    if (!previous || !queryLogTrace(prior.messages, "")) return;
    const priorSources = reportSources(prior.messages.filter((m) => m.role === "tool"));
    context.push({ ...previous, query_periods: priorSources?.map(queryPeriod) });
  }
  return JSON.stringify({
    history: context,
    ...current,
    category: fragment(turn.category),
    expected,
    criteria,
    delivery: trace.report_labels,
    receipts,
  });
}
