import { calculationSchema } from "../business-context/organizationSet.js";
import { Type, type Static } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { currentTurnMessages } from "../answerEvidence.js";
import { BackendApiError } from "../backendClient.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import { isCalendarDate } from "../tools/shared.js";

export const DISCOVERY_READ = "metric_discovery_read";
export const coverageKind = Type.Union([
  Type.Literal("union"),
  Type.Literal("each"),
  Type.Literal("common"),
]);
export const metricRequest = Type.Object(
  {
    mode: Type.Union([Type.Literal("examples"), coverageKind]),
    start: Type.Optional(Type.String()),
    end: Type.Optional(Type.String()),
    page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
    page_size: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
  },
  {
    additionalProperties: false,
    description:
      "问可问哪些数据用examples，来自启用目录。实际有过记录用union（至少一家）、each（逐家）、common（区间内每家都有，不要求同日）。限定期间必须同时给出start、end，格式YYYY-MM-DD。",
  },
);
export type MetricRequest = Static<typeof metricRequest>;
export function validRequest(input: MetricRequest) {
  if (!Check(metricRequest, input)) return false;
  const { start, end } = input;
  if (input.mode === "examples") return Object.keys(input).every((k) => k === "mode");
  return (
    (start === undefined && end === undefined) ||
    (!!start && !!end && isCalendarDate(start) && isCalendarDate(end) && start <= end)
  );
}

const text = Type.String({ minLength: 1 });
const count = Type.Integer({ minimum: 0 });
const metric = Type.Object({ metric_code: text, metric_name: text });
const group = Type.Object({
  label: Type.String(),
  total: count,
  items: Type.Array(
    Type.Object({
      metric_code: Type.Optional(text),
      metric_name: text,
    }),
  ),
  has_more: Type.Boolean(),
});
const result = Type.Object({
  groups: Type.Array(group),
  total: Type.Optional(count),
  limitation: Type.Optional(text),
  failed_codes: Type.Optional(Type.Array(text)),
  failed: Type.Optional(Type.Boolean()),
});
type Facts = Static<typeof result>;
const proof = Type.Object({
  kind: Type.Literal(DISCOVERY_READ),
  operation_id: text,
  status: Type.Literal("succeeded"),
  request: metricRequest,
  facts: result,
  summary_only: Type.Boolean(),
  scope: Type.String(),
  pending: Type.Array(Type.Object({ index: count, status: text, excerpt: Type.Optional(text) })),
  history_sources: Type.Object({
    organizationScopes: Type.Array(Type.Array(text)),
    membership_codes: Type.Optional(Type.Array(text, {minItems: 1})),
    excluded: Type.Optional(Type.Array(text)),
    calculation: Type.Optional(calculationSchema),
  }),
});
export type Discovery = Static<typeof proof>;
export function isDiscovery(value: unknown): value is Discovery {
  return Check(proof, value);
}
export function preparedDiscovery(messages: readonly AgentMessage[], operation?: string) {
  for (const m of currentTurnMessages([...messages]).reverse()) {
    if (m.role !== "toolResult" || m.isError || !isDiscovery(m.details)) continue;
    if (!operation || operation === m.details.operation_id) return m.details;
  }
}

const overview = Type.Object({
  total: count,
  groups: Type.Array(
    Type.Object({
      unit: text,
      count: Type.Integer({ minimum: 1 }),
      examples: Type.Array(Type.Object({ name: text }), { minItems: 1 }),
    }),
  ),
});
const pageSchema = Type.Object({
  status: Type.Literal("succeeded"),
  mode: Type.Literal("metrics"),
  request: Type.Object({
    org_codes: Type.Array(text),
    dimension: Type.Literal("metrics"),
    match: Type.Literal("any"),
    start: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    end: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    metric_codes: Type.Optional(Type.Array(text)),
    page: count,
    page_size: count,
  }),
  metric_count: count,
  org_count: count,
  items: Type.Array(metric),
  page: count,
  page_size: count,
  has_more: Type.Boolean(),
});
const unavailable = (): Facts => ({
  groups: [],
  failed: true,
  limitation: "指标资料暂时无法核实，不能判断为没有记录。",
});
const narrow = (): Facts => ({
  groups: [],
  limitation: "本次范围超过完整核对预算，请缩小机构或期间范围。",
});
const maxReads = 12;

/** 只在本次请求内复用同一份成功回执，不跨用户、轮次或权限检查复用。 */
const cache = new WeakMap<AskMetricRequestContext, Map<string, Promise<Facts>>>();
export async function discover(
  request: AskMetricRequestContext,
  spec: MetricRequest,
  codes: string[],
  signal?: AbortSignal,
): Promise<Facts> {
  signal?.throwIfAborted();
  if (!validRequest(spec) || (spec.mode !== "examples" && !codes.length)) return unavailable();
  const key = JSON.stringify([
    request.actor.id,
    request.actor.org_code,
    request.sessionId,
    request.operationId,
    codes,
    spec.mode,
    spec.start,
    spec.end,
    spec.page ?? 1,
    spec.page_size ?? 12,
  ]);
  const saved = cache.get(request) ?? new Map<string, Promise<Facts>>();
  cache.set(request, saved);
  const existing = saved.get(key);
  if (existing) return existing;
  const task = readFacts(request, spec, codes, signal);
  saved.set(key, task);
  try {
    const facts = await task;
    signal?.throwIfAborted();
    if (facts.failed) saved.delete(key);
    return facts;
  } catch (err) {
    saved.delete(key);
    if (signal?.aborted || !(err instanceof BackendApiError) || [401, 403].includes(err.status))
      throw err;
    return unavailable();
  }
}

async function readFacts(
  request: AskMetricRequestContext,
  spec: MetricRequest,
  codes: string[],
  signal?: AbortSignal,
): Promise<Facts> {
  if (spec.mode === "examples") {
    const data = await request.backend.metricCatalogOverview({ signal });
    if (
      !Check(overview, data) ||
      !Number.isSafeInteger(data.total) ||
      data.groups.reduce((n, g) => n + g.count, 0) !== data.total ||
      data.groups.some(
        (g) => g.examples.length > g.count || g.examples.some((item) => !item.name.trim()),
      )
    )
      return unavailable();
    return {
      total: data.total,
      groups: data.groups.map((g) => ({
        label: g.unit,
        total: g.count,
        has_more: g.count > g.examples.length,
        items: g.examples.map((item) => ({ metric_name: item.name })),
      })),
    };
  }
  const { mode, start, end, page = 1, page_size: size = 12 } = spec;
  if (codes.length > 100 || (mode !== "union" && codes.length > maxReads)) return narrow();
  const groups: Facts["groups"] = [];
  // 逐家查询的证据互相独立。权限拒绝或取消由 discover 抛出，停止后续访问。
  if (mode === "each") {
    const failed: string[] = [];
    for (const code of codes) {
      const item = await discover(request, { ...spec, mode: "union" }, [code], signal);
      if (item.groups[0]) groups.push({ ...item.groups[0], label: code });
      else failed.push(code);
    }
    return failed.length ? { ...unavailable(), groups, failed_codes: failed } : { groups };
  }
  const sets = mode === "union" ? [codes] : codes.map((code) => [code]);
  let reads = 0;
  let common: Map<string, string> | undefined;
  for (const orgs of sets) {
    const all = new Map<string, string>();
    let total: number | undefined;
    for (let n = mode === "common" ? 1 : page; ; n++) {
      signal?.throwIfAborted();
      if (++reads > maxReads) return narrow();
      const page_size = mode === "common" ? 50 : size;
      const response = await request.backend.dataAvailability(
        {
          dimension: "metrics",
          org_codes: orgs,
          match: "any",
          ...(start && end ? { start, end } : {}),
          page: n,
          page_size,
        },
        { signal },
      );
      signal?.throwIfAborted();
      if (!Check(pageSchema, response)) return unavailable();
      const r = response.request;
      if (
        JSON.stringify([...orgs].sort()) !== JSON.stringify([...r.org_codes].sort()) ||
        r.metric_codes?.length ||
        response.org_count !== orgs.length ||
        (r.start ?? undefined) !== start ||
        (r.end ?? undefined) !== end ||
        response.page !== n ||
        response.page_size !== page_size ||
        r.page !== n ||
        r.page_size !== page_size ||
        !Number.isSafeInteger(response.metric_count) ||
        (total !== undefined && response.metric_count !== total)
      )
        return unavailable();
      total = response.metric_count;
      if (
        response.has_more !== n * page_size < total ||
        response.items.length !== Math.min(page_size, Math.max(0, total - (n - 1) * page_size))
      )
        return unavailable();
      for (const item of response.items) {
        if (all.has(item.metric_code) || !item.metric_name.trim()) return unavailable();
        all.set(item.metric_code, item.metric_name);
      }
      if (mode !== "common") {
        groups.push({
          label: "",
          total,
          items: response.items,
          has_more: response.has_more,
        });
        break;
      }
      if (!response.has_more) break;
    }
    if (mode === "common") {
      if (all.size !== total) return unavailable();
      if (!common) common = all;
      else
        for (const [code, name] of common) {
          if (!all.has(code)) common.delete(code);
          else if (all.get(code) !== name) return unavailable();
        }
    }
  }
  if (common) {
    const entries = [...common].sort(([a], [b]) => a.localeCompare(b));
    groups.push({
      label: "",
      total: entries.length,
      has_more: page * size < entries.length,
      items: entries
        .slice((page - 1) * size, page * size)
        .map(([metric_code, metric_name]) => ({ metric_code, metric_name })),
    });
  }
  return { groups };
}

export function catalogText(name: string) {
  return name
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/[\\`*_[\]<>|]/gu, "\\$&");
}

// 目录事实与面向用户的表达分离。内部编码只作授权和关联，不作为模型要转述的文本。
export function discoveryFacts(d: Discovery, names: Map<string, string>) {
  const {groups, total, limitation, failed_codes} = d.facts;
  const examples = d.request.mode === "examples";
  return {
    request: d.request, total, limitation,
    ...(examples ? {coverage: catalogLimit} : {}),
    groups: groups.map(g => ({
      ...(examples ? {unit: catalogText(g.label)} : g.label ? {organization: organizationLabel(d, names, g.label)} : {}),
      count: g.total, has_more: g.has_more,
      ...(!d.summary_only ? {items: g.items.map(item => catalogText(item.metric_name))} : {}),
    })),
    ...(failed_codes?.length ? {unavailable: failed_codes.map(code => organizationLabel(d, names, code))} : {}),
  };
}

export const catalogLimit = "示例来自全局目录，具体机构和统计日是否有数需另查。";

/** 允许模型挑选与问题相关的例子和编排顺序，不将整页目录强塞给用户。 */
export function exampleReferences(d: Discovery) {
  if (d.request.mode !== "examples" || d.summary_only || d.facts.limitation) return [];
  return d.facts.groups
    .flatMap((group) =>
      group.items.map((item) => ({
        name: catalogText(item.metric_name),
        unit: catalogText(group.label),
      })),
    )
    .map((item, index) => ({ ...item, ref: "example_" + (index + 1) }));
}

/** 数字、页界、机构与指标名称全部来自同一份回执，不由模型重算交集或照写目录。 */
export function metricReference(d: Discovery, names: Map<string, string>) {
  const { request: spec, facts } = d;
  if (facts.limitation && !facts.failed_codes?.length) return facts.limitation;
  if (spec.mode === "examples") {
    const total = "当前启用目录共" + facts.total + "个指标。";
    if (d.summary_only || !facts.total) return total;
    return (
      total +
      "可问的指标示例包括" +
      facts.groups
        .slice(0, 6)
        .flatMap((g) => g.items.slice(0, 1).map((item) => catalogText(item.metric_name)))
        .join("、") +
      "。" +
      catalogLimit
    );
  }
  const period = spec.start ? spec.start + " 至 " + spec.end : "全部已记录期间";
  const meaning = {
    union: "范围内至少一家有记录",
    each: "逐家核实指标记录",
    common: "每家在区间内均有记录，不要求同日",
  }[spec.mode];
  return [
    period + "，" + meaning + "。记录不保证有有效数值。",
    ...facts.groups.map((g) => {
      const label = g.label ? organizationLabel(d, names, g.label) + "，" : "";
      const list = g.items.map((x) => catalogText(x.metric_name)).join("、");
      return (
        label +
        "共" +
        g.total +
        "个指标" +
        (d.summary_only
          ? ""
          : "，第" +
            (spec.page ?? 1) +
            "页" +
            (g.has_more ? "（还有后续页）" : "（无后续页）") +
            (list ? "，" + list : "，本页为空")) +
        "。"
      );
    }),
    ...(facts.failed_codes?.length
      ? [
          facts.failed_codes.map((code) => organizationLabel(d, names, code)).join("、") +
            "的指标记录暂时无法核实，不能判断为没有记录。",
        ]
      : []),
  ].join("\n\n");
}

function organizationLabel(d: Discovery, names: Map<string, string>, code: string) {
  return d.summary_only
    ? "第" + (d.history_sources.organizationScopes.flat().indexOf(code) + 1) + "家机构"
    : names.get(code);
}
