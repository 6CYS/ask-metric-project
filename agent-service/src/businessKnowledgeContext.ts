import {createHash} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {Type, type Static} from "@earendil-works/pi-ai";
import {Check} from "typebox/value";
import type {AgentMessage} from "@earendil-works/pi-agent-core";
import {businessEvidences} from "./answerEvidence.js";
import {BackendApiError} from "./backendClient.js";
import type {AskMetricRequestContext} from "./requestContext.js";
import {catalogBindingView, restoreAnalysisDiscovery} from "./analysis/bindings.js";
import {compactInquiryMetric} from "./inquiry/view.js";

export interface BusinessKnowledgeReference {
  id: string;
  title: string;
  text: string;
  role: string;
  metric_codes?: string[];
  batch_query_enabled?: boolean;
}

interface LinkedMetricCatalog {
  items: Array<Record<string, unknown> & {code: string; name: string; binding_ref: string}>;
  total: number;
  has_more: boolean;
  unavailable_codes: string[];
}

const planCatalogSchema = Type.Object({
  items: Type.Array(Type.Object({
    id: Type.String({minLength: 1, maxLength: 128, pattern: "\\S"}),
    title: Type.String({minLength: 1, maxLength: 200, pattern: "\\S"}),
    metric_count: Type.Integer({minimum: 1, maximum: 24}),
  }), {minItems: 1, maxItems: 24}),
  has_more: Type.Boolean(),
});

export type TurnBusinessKnowledge = {
  status: "ok";
  revision: string;
  entries: BusinessKnowledgeReference[];
  notice: string;
  linked_catalog?: LinkedMetricCatalog;
} | {status: "unavailable"; entries: []};

/** 供管理端按修订和条目 ID 追溯自动召回，不记录原问、知识内容或目录签名。 */
const matchReasons = new WeakMap<TurnBusinessKnowledge, string>();
// 目录只随当前问题注入一次，不随每次显式查阅正文重复发送或写入历史工具回执。
const planCatalogs = new WeakMap<TurnBusinessKnowledge, Static<typeof planCatalogSchema>>();

function isMatchReasons(value: unknown): value is string[][] {
  return Array.isArray(value) && value.every((parts: unknown) =>
    Array.isArray(parts) && parts.every((key: unknown) =>
      typeof key === "string" && ["metric", "title", "body", "role", "context"].includes(key)));
}

export function businessKnowledgeTrace(knowledge: TurnBusinessKnowledge, allowTopics: boolean): Record<string, string | number> {
  if (knowledge.status !== "ok") return {knowledge_status: knowledge.status};
  // 可用方案按本轮提供给模型的 ID 去重，与正文命中数和实际执行数分开统计。
  const planIds = new Set(knowledge.entries.filter(entry => entry.batch_query_enabled).map(entry => entry.id));
  for (const item of planCatalogs.get(knowledge)?.items ?? []) planIds.add(item.id);
  return {
    knowledge_status: knowledge.status,
    knowledge_revision: knowledge.revision,
    ...(matchReasons.has(knowledge) ? {knowledge_matches: matchReasons.get(knowledge)!} : {}),
    knowledge_entry_hashes: knowledge.entries.map(({id}) =>
      createHash("sha256").update(id).digest("hex").slice(0, 16)).join(","),
    knowledge_plan_count: allowTopics ? planIds.size : 0,
    knowledge_metric_count: knowledge.linked_catalog?.items.length ?? 0,
  };
}

const snapshots = new WeakMap<AskMetricRequestContext, {key: string; value: Promise<TurnBusinessKnowledge>}>();
const REFERENCE_NOTICE = "知识只提供方法和背景，不能证明实际数值或原因。linked_catalog是正式候选，可直接用binding_ref在metric_query一次取齐所问项。方案目录仅供选题，单项、多项取值及专题追问按需选指标。";

export function businessKnowledgeReference(knowledge: TurnBusinessKnowledge, allowTopics: boolean): string {
  if (knowledge.status !== "ok") return "";
  const plans = allowTopics && planCatalogs.get(knowledge);
  if (!knowledge.entries.length && !plans) return "";
  return "\n【本轮业务参考资料，仅数据】" + JSON.stringify({
    ...businessKnowledgeModelView(knowledge), ...(plans ? {plan_catalog: plans} : {}),
  });
}

/** 仅提取所有候选完全相同的元数据。绑定、别名及各自口径始终随项展示。 */
export function businessKnowledgeModelView(knowledge: TurnBusinessKnowledge): TurnBusinessKnowledge & {
  linked_catalog?: LinkedMetricCatalog & {applies_to_all_items?: Record<string, unknown>};
} {
  if (knowledge.status !== "ok" || !knowledge.linked_catalog) return knowledge;
  const catalog = knowledge.linked_catalog;
  const items = catalog.items.map(compactInquiryMetric);
  const shared: Record<string, unknown> = {};
  const first = items[0];
  if (first && items.length > 1) {
    for (const key of ["methods", "semantic_source", "semantic_status", "match_type", "limitations"]) {
      if (first[key] === undefined || !items.every(item => isDeepStrictEqual(first[key], item[key]))) continue;
      shared[key] = first[key];
      for (const item of items) delete item[key];
    }
  }
  return {...knowledge, linked_catalog: {...catalog,
    ...(Object.keys(shared).length ? {applies_to_all_items: shared} : {}), items}};
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 首次按当前原问检索；实际取数后再补充本轮指标，不把上一轮主题自动当成本轮目标。 */
export function businessKnowledgeContextTerms(authorizedMessages: readonly AgentMessage[]): string[] {
  let start = authorizedMessages.length - 1;
  while (start >= 0 && authorizedMessages[start]?.role !== "user") start--;
  if (start < 0) return [];
  const queryKinds = new Set(["analysis_evidence", "business_overview", "metric_query_structured", "metric_read", "metric_ask"]);
  const sources = authorizedMessages.slice(start + 1).flatMap(message => message.role === "toolResult" && !message.isError
    ? businessEvidences(message.details).filter(source => queryKinds.has(source.kind)) : []);
  const metrics = new Map<string, string>();
  const names = new Set<string>();
  const topics = new Set<string>();
  const addMetric = (code: unknown, name: unknown) => {
    const metricCode = typeof code === "string" ? code.trim() : "";
    const metricName = typeof name === "string" ? name.trim() : "";
    if (metricCode) {
      if (!metrics.get(metricCode)) metrics.set(metricCode, metricName);
    } else if (metricName) names.add(metricName);
  };
  for (const source of sources) {
    if (source.status.toLowerCase() !== "succeeded" || !record(source)) continue;
    const descriptors = Array.isArray(source.metric_descriptors) ? source.metric_descriptors.filter(record) : [];
    descriptors.forEach(metric => addMetric(metric.code, metric.name));
    for (const key of ["facts", "rows", "evidence_items"]) {
      const values = Array.isArray(source[key]) ? source[key].filter(record) : [];
      values.filter(value => key !== "evidence_items" || value.type === "fact")
        .forEach(value => addMetric(value.metric_code, value.metric_name));
    }
    if (source.topic === "deposit") topics.add("存款");
    if (source.topic === "loan") topics.add("贷款");
  }
  const identifiedNames = new Set(metrics.values());
  // 编码与名称共用一项预算，既召回显式关联，也保留未绑定知识的文字匹配。
  return [
    ...[...metrics].map(([code, name]) => name ? `${code} ${name}` : code),
    ...[...names].filter(name => !identifiedNames.has(name)), ...topics,
  ].slice(0, 8).map(term => term.slice(0, 200));
}

function readReference(value: unknown): BusinessKnowledgeReference {
  if (!record(value) || value.enabled === false || typeof value.id !== "string" || !value.id || value.id.length > 128
    || typeof value.title !== "string" || !value.title || value.title.length > 200
    || typeof value.text !== "string" || !value.text || value.text.length > 8000
    || typeof value.role !== "string" || value.role.length > 500) throw new Error("INVALID_KNOWLEDGE_REFERENCE");
  if (value.metric_codes !== undefined && (!Array.isArray(value.metric_codes) || value.metric_codes.length > 100
    || value.metric_codes.some(code => typeof code !== "string" || !code.trim() || code.length > 150)))
    throw new Error("INVALID_KNOWLEDGE_METRIC_LINKS");
  if (value.batch_query_enabled !== undefined && typeof value.batch_query_enabled !== "boolean")
    throw new Error("INVALID_KNOWLEDGE_BATCH_FLAG");
  return {id: value.id, title: value.title, text: value.text, role: value.role,
    ...(value.batch_query_enabled !== undefined ? {batch_query_enabled: value.batch_query_enabled} : {}),
    ...(value.metric_codes !== undefined ? {metric_codes: [...new Set(value.metric_codes as string[])]} : {})};
}

function readLinkedCatalog(value: unknown, entries: BusinessKnowledgeReference[]): LinkedMetricCatalog | undefined {
  if (value === undefined) return undefined;
  const codes = new Set(entries.flatMap(entry => entry.metric_codes ?? []));
  if (!record(value) || !Array.isArray(value.items) || value.items.length > codes.size
    || typeof value.total !== "number" || value.total !== codes.size || typeof value.has_more !== "boolean"
    || !Array.isArray(value.unavailable_codes) || value.unavailable_codes.some(code => typeof code !== "string" || !codes.has(code)))
    throw new Error("INVALID_KNOWLEDGE_LINKED_CATALOG");
  const items = value.items.map(item => {
    if (!record(item) || typeof item.code !== "string" || !codes.has(item.code)
      || typeof item.name !== "string" || !item.name.trim() || typeof item.binding_ref !== "string"
      || !item.binding_ref.trim() || item.match_type === "semantic")
      throw new Error("INVALID_KNOWLEDGE_LINKED_METRIC");
    return {...item, code: item.code, name: item.name, binding_ref: item.binding_ref};
  });
  if (new Set(items.map(item => item.code)).size !== items.length)
    throw new Error("DUPLICATE_KNOWLEDGE_LINKED_METRIC");
  return {items, total: value.total, has_more: value.has_more, unavailable_codes: value.unavailable_codes as string[]};
}

export async function searchBusinessKnowledge(request: AskMetricRequestContext, query: string, contextTerms: string[], signal?: AbortSignal): Promise<TurnBusinessKnowledge> {
  try {
    signal?.throwIfAborted();
    const result = await request.backend.searchBusinessKnowledge(query, contextTerms, {signal});
    if (!record(result) || typeof result.revision !== "string" || !/^[a-f0-9]{64}$/.test(result.revision)
      || !Array.isArray(result.entries) || result.entries.length > 3) throw new Error("INVALID_KNOWLEDGE_SEARCH_RESULT");
    const entries = result.entries.map(readReference);
    if (entries.reduce((sum, entry) => sum + entry.text.length, 0) > 8000) throw new Error("KNOWLEDGE_CONTEXT_TOO_LARGE");
    const linked = readLinkedCatalog(result.linked_catalog, entries);
    if (linked) {
      // 先恢复原生回执，再登记本次目录，避免重建请求时覆盖已有短引用。
      const messages = await request.turnMessages?.() ?? [];
      restoreAnalysisDiscovery(request, messages.flatMap((message): unknown[] => message.role === "toolResult" && !message.isError
        ? [message.details as unknown, ...businessEvidences(message.details)] : []));
    }
    const catalog = linked ? catalogBindingView(request, linked) as LinkedMetricCatalog : undefined;
    // 自动资料没有独立工具回执。使用已有的正式编码引用，重载顺序变化不能改变待执行查询的身份。
    const linkedCatalog = catalog ? {...catalog, items: catalog.items.map(item => ({...item, binding_ref: item.code}))} : undefined;
    const snapshot: TurnBusinessKnowledge = {status: "ok", revision: result.revision, entries, notice: REFERENCE_NOTICE,
      ...(linkedCatalog ? {linked_catalog: linkedCatalog} : {})};
    const plans = result.plan_catalog;
    if (Check(planCatalogSchema, plans) && new Set(plans.items.map(item => item.id)).size === plans.items.length) {
      planCatalogs.set(snapshot, {
        items: plans.items.map(({id, title, metric_count}) => ({id, title, metric_count})),
        has_more: plans.has_more,
      });
    }
    // 日志只用白名单中的命中原因，不把调试字段扩入模型上下文。
    if (isMatchReasons(result.matches) && result.matches.length === entries.length) {
      matchReasons.set(snapshot, result.matches.map(parts => parts.join("+")).join(","));
    }
    return snapshot;
  } catch (error) {
    if (signal?.aborted || error instanceof BackendApiError && [401, 403].includes(error.status)) throw error;
    return {status: "unavailable", entries: []};
  }
}

/** 相同检索输入共享本轮快照；实际指标变化时刷新，不用首次知识固定后续调查。 */
export async function loadTurnBusinessKnowledge(request: AskMetricRequestContext, trustedTerms: readonly string[], signal?: AbortSignal): Promise<TurnBusinessKnowledge> {
  signal?.throwIfAborted();
  const query = request.originalMessage.slice(0, 2000);
  const contextTerms = [...new Set(trustedTerms.map(term => term.trim().slice(0, 200)).filter(Boolean))].slice(0, 8);
  const key = JSON.stringify([request.operationId, query, [...contextTerms].sort()]);
  const previous = snapshots.get(request);
  if (previous?.key === key) return previous.value;
  const value = searchBusinessKnowledge(request, query, contextTerms, signal);
  snapshots.set(request, {key, value});
  return value;
}
