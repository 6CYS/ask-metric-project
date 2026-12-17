import {createHash} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import type {AgentMessage} from "@earendil-works/pi-agent-core";
import {businessEvidences} from "./answerEvidence.js";
import {BackendApiError} from "./backendClient.js";
import type {AskMetricRequestContext} from "./requestContext.js";
import {catalogBindingView} from "./analysis/bindings.js";
import {restoreTurnDiscovery} from "./tools/turnContract.js";
import {compactInquiryMetric} from "./inquiry/view.js";

export interface BusinessKnowledgeReference {
  id: string;
  title: string;
  text: string;
  role: string;
  metric_codes?: string[];
  batch_query_enabled?: boolean;
  plan_version?: string;
}

interface LinkedMetricCatalog {
  items: Array<Record<string, unknown> & {code: string; name: string; binding_ref: string}>;
  total: number;
  has_more: boolean;
  unavailable_codes: string[];
}

export type TurnBusinessKnowledge = {
  status: "ok";
  revision: string;
  entries: BusinessKnowledgeReference[];
  notice: string;
  linked_catalog?: LinkedMetricCatalog;
} | {status: "unavailable"; entries: []};

/** 供管理端按修订和条目 ID 追溯自动召回，不记录原问、知识内容或目录签名。 */
const matchReasons = new WeakMap<TurnBusinessKnowledge, string>();
function isMatchReasons(value: unknown): value is string[][] {
  return Array.isArray(value) && value.every((parts: unknown) =>
    Array.isArray(parts) && parts.every((key: unknown) =>
      typeof key === "string" && ["metric", "title", "body", "role", "context"].includes(key)));
}

export function businessKnowledgeTrace(knowledge: TurnBusinessKnowledge): Record<string, string | number> {
  if (knowledge.status !== "ok") return {knowledge_status: knowledge.status};
  return {
    knowledge_status: knowledge.status,
    knowledge_revision: knowledge.revision,
    ...(matchReasons.has(knowledge) ? {knowledge_matches: matchReasons.get(knowledge)!} : {}),
    knowledge_entry_hashes: knowledge.entries.map(({id}) =>
      createHash("sha256").update(id).digest("hex").slice(0, 16)).join(","),
    knowledge_plan_count: knowledge.entries.filter(entry => entry.batch_query_enabled).length,
    knowledge_metric_count: knowledge.linked_catalog?.items.length ?? 0,
  };
}

const snapshots = new WeakMap<AskMetricRequestContext, {key: string; value: Promise<TurnBusinessKnowledge>}>();
const REFERENCE_NOTICE = "业务参考资料提供分析方法和背景；linked_catalog为正式目录候选，按需选择binding_ref。适用且batch_query_enabled=true时用id和plan_version调用topic_query；缺少版本时仅作参考，按需直接查指标。知识及目录候选均不能证明实际数值或原因。";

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
  const priority = new Set(authorizedMessages.slice(start + 1).flatMap(message => {
    if (message.role !== "toolResult" || message.isError || !record(message.details)) return [];
    const target = message.details.inquiry_target_snapshot;
    if (!record(target) || !Array.isArray(target.required_metrics)) return [];
    return target.required_metrics.filter(record).map(item => item.metric_code);
  }));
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
    for (const metric of descriptors) {
      if (priority.has(metric.base_metric_code)) priority.add(metric.code);
      addMetric(metric.code, metric.name);
    }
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
    ...[...metrics].sort(([a],[b]) => Number(priority.has(b)) - Number(priority.has(a))).map(([code, name]) => name ? `${code} ${name}` : code),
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
  if (value.plan_version !== undefined && (typeof value.plan_version !== "string" || !/^[a-f0-9]{64}$/.test(value.plan_version)))
    throw new Error("INVALID_KNOWLEDGE_PLAN_VERSION");
  return {...(value.plan_version ? {plan_version: value.plan_version} : {}), id: value.id, title: value.title, text: value.text, role: value.role,
    ...(value.batch_query_enabled !== undefined ? {batch_query_enabled: value.batch_query_enabled && Boolean(value.plan_version)} : {}),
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

export async function searchBusinessKnowledge(request: AskMetricRequestContext, query: string, contextTerms: string[], signal?: AbortSignal, identity: "alias" | "code" = "code"): Promise<TurnBusinessKnowledge> {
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
      restoreTurnDiscovery(request, messages);
    }
    const catalog = linked ? catalogBindingView(request, linked, undefined, identity) as LinkedMetricCatalog : undefined;
    // 自动资料没有独立工具回执。使用已有的正式编码引用，重载顺序变化不能改变待执行查询的身份。
    const linkedCatalog = catalog && identity === "code"
      ? {...catalog, items: catalog.items.map(item => ({...item, binding_ref: item.code}))} : catalog;
    const snapshot: TurnBusinessKnowledge = {status: "ok", revision: result.revision, entries, notice: REFERENCE_NOTICE,
      ...(linkedCatalog ? {linked_catalog: linkedCatalog} : {})};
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
  const key = JSON.stringify([request.operationId, query, contextTerms]);
  const previous = snapshots.get(request);
  if (previous?.key === key) return previous.value;
  const value = searchBusinessKnowledge(request, query, contextTerms, signal);
  snapshots.set(request, {key, value});
  try {
    return await value;
  } catch (error) {
    if (snapshots.get(request)?.value === value) snapshots.delete(request);
    throw error;
  }
}
