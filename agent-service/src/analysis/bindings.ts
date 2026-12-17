import type {AskMetricRequestContext} from "../requestContext.js";
import type {AnalysisPlan} from "./contracts.js";
import {BusinessInputError} from "../business-context/inputError.js";
import type {AgentMessage} from "@earendil-works/pi-agent-core";

/** 主题是本轮正式目录推荐的辅助方法，不从历史主题或用户关键词推定。 */
export function analysisTopicHints(messages: readonly AgentMessage[]): Array<"loan" | "deposit"> {
  const topics = new Set<"loan" | "deposit">();
  let start = messages.length - 1;
  while (start >= 0 && messages[start]?.role !== "user") start -= 1;
  for (const message of messages.slice(start + 1)) {
    if (message.role !== "toolResult" || message.isError || message.toolName !== "analysis_catalog") continue;
    const receipt = message.details as {kind?: string; status?: string; topic_hints?: unknown} | undefined;
    if (receipt?.kind !== "analysis_catalog" || receipt.status !== "succeeded" || !Array.isArray(receipt.topic_hints)) continue;
    for (const hint of receipt.topic_hints) {
      const topic = hint && typeof hint === "object" ? (hint as {topic?: unknown}).topic : undefined;
      if (topic === "loan" || topic === "deposit") topics.add(topic);
    }
  }
  return [...topics];
}

// 短引用限定当前用户回合；恢复时只从原生工具回执还原，后端仍复核签名与版本。
class TurnBindings extends Map<string, string> {
  // 旧回执无法还原的引用也曾出现在上下文，不能再分给别的指标。
  readonly issued = new Set<string>();
}
const registries = new WeakMap<AskMetricRequestContext, TurnBindings>();
export const analysisDiscoveryStarted = (request: AskMetricRequestContext) => registries.has(request);
const rounds = new WeakMap<AskMetricRequestContext, number>();
export interface QueryRecoveryCatalogSource {
  operation_id: string; plan_ref: string; step_id: string; target_ref: string; original_message: string; metric_expression: string;
}
export interface AnalysisCandidate {code: string; name: string; aliases?: string[]; binding_ref: string; match_type?: string; source_metric_code?: string; base_name?: string; value_basis?: string; unit?: string | null;
  base_metric_code?: string; source_amount_base_code?: string | null; comparison_period?: "mom" | "yoy" | "ytd";
  value_policy?: string; value_encoding?: "ratio" | "percent" | null;
  source_value_encoding?: "ratio" | "percent" | null;
  query_recovery?: QueryRecoveryCatalogSource; analysis_hint?: {
  topic: string; topic_name: string; section: string; metric_id: string; comparison?: string; comparison_role?: string; default_sections: string[];
}}
const candidates = new WeakMap<AskMetricRequestContext, Map<string, AnalysisCandidate>>();
const plans = new WeakMap<AskMetricRequestContext, AnalysisPlan[]>();
/** 执行适配器克隆请求以绑定 Frame 时，仍共享同一回合的目录与短引用状态。 */
export function inheritAnalysisState(source: AskMetricRequestContext, target: AskMetricRequestContext) {
  const bindings = registries.get(source), discovered = candidates.get(source), selected = plans.get(source);
  if (bindings) registries.set(target, bindings);
  if (discovered) candidates.set(target, discovered);
  if (selected) plans.set(target, selected);
  rounds.set(target, analysisDiscoveryRounds(source));
}
export const analysisCandidates = (request: AskMetricRequestContext) => [...(candidates.get(request)?.values() ?? [])];
export function registerAnalysisPlan(request: AskMetricRequestContext, plan: AnalysisPlan) {
  const previous = plans.get(request) ?? [];
  if (!previous.some(item => JSON.stringify(item) === JSON.stringify(plan))) plans.set(request, [...previous, plan]);
}
export function analysisBudget(request: AskMetricRequestContext) {
  const topics = new Set(analysisCandidates(request).flatMap(item => item.analysis_hint ? [item.analysis_hint.topic] : []));
  const questions = new Set((plans.get(request) ?? []).flatMap(plan => plan.requirements.map(item => item.question)));
  const breadth = Math.max(topics.size, Math.ceil(questions.size / 2), 1);
  return {discovery: Math.min(10, 4 + (breadth - 1) * 2), executions: Math.min(6, 3 + breadth - 1),
    tools: Math.min(36, 24 + (breadth - 1) * 4)};
}
export const analysisDiscoveryRounds = (request: AskMetricRequestContext) => rounds.get(request) ?? 0;
export const registerAnalysisDiscovery = (request: AskMetricRequestContext) => {
  const count = analysisDiscoveryRounds(request) + 1;
  rounds.set(request, count);
  return count;
};
export const catalogBindingState = (request: AskMetricRequestContext) => Object.fromEntries(registries.get(request) ?? []);
/** 只比对新版或历史引用中明示的指标身份，签名、主体、可用性和版本仍由后端 resolve 核定。 */
function matchesBindingCode(signed: string, code: string) {
  const fields = signed.split(".");
  if (fields[0] === "m1")
    return fields.length === 4 && fields[1] === Buffer.from(code).toString("base64url");
  if (fields.length !== 2 || !fields[0]) return true;
  try {
    const payload: unknown = JSON.parse(Buffer.from(fields[0], "base64url").toString());
    return !!payload && typeof payload === "object" && "c" in payload && payload.c === code;
  } catch {
    return false;
  }
}

/** 同一张回执上的候选、编码与短引用须指向同一签名。签名有效不代表选中了该项。 */
export function receiptBindings(raw: unknown, issued?: Set<string>) {
  const receipt = raw as {candidate_map?: AnalysisCandidate[]; binding_map?: Record<string, string>;
    metric_descriptors?: AnalysisCandidate[]; followup_metrics?: AnalysisCandidate[]};
  const items = Array.isArray(receipt?.candidate_map) ? receipt.candidate_map : [];
  const bindings = receipt?.binding_map;
  const originals = new Map<string, string | null>();
  for (const group of [receipt?.metric_descriptors, receipt?.followup_metrics]) {
    if (!Array.isArray(group)) continue;
    for (const field of group) {
      if (!field?.code) continue;
      const old = originals.get(field.code);
      originals.set(field.code, old === undefined || old === field.binding_ref ? field.binding_ref : null);
    }
  }
  const keys = new Map<string, AnalysisCandidate | null>();
  for (const item of items) {
    if (typeof item?.binding_ref === "string" && /^k\d+$/u.test(item.binding_ref)) issued?.add(item.binding_ref);
    if (!item || typeof item.code !== "string" || !item.code || typeof item.binding_ref !== "string") continue;
    const code = "code:" + item.code;
    for (const key of new Set([code, item.binding_ref])) keys.set(key, keys.has(key) ? null : item);
  }
  const entries = new Map<string, {item: AnalysisCandidate; signed: string}>();
  for (const [key, item] of keys) {
    if (!item || item.match_type === "semantic") continue;
    const code = "code:" + item.code;
    const signed = bindings?.[code];
    if (typeof signed !== "string" || !signed.trim() || keys.get(code) !== item ||
        keys.get(item.binding_ref) !== item || bindings?.[item.binding_ref] !== signed ||
        (item.binding_ref !== code && !/^k\d+$/u.test(item.binding_ref))) continue;
    if (originals.has(item.code) && originals.get(item.code) !== signed) continue;
    if (!matchesBindingCode(signed, item.code)) continue;
    entries.set(key, {item, signed});
  }
  return entries;
}

/** 同一签名既可能来自精简知识目录，也可能来自正式比较目录。短引用与口径分别保留。 */
function combineCandidate(previous: AnalysisCandidate, next: AnalysisCandidate): AnalysisCandidate | undefined {
  for (const key of ["code", "source_metric_code", "base_metric_code", "source_amount_base_code",
    "comparison_period", "value_basis", "unit", "value_policy", "value_encoding", "source_value_encoding"] as const) {
    if (previous[key] !== undefined && next[key] !== undefined && previous[key] !== next[key]) return;
  }
  return {...previous, ...next, binding_ref:next.binding_ref.startsWith("code:") ? previous.binding_ref : next.binding_ref};
}

export function restoreAnalysisDiscovery(request: AskMetricRequestContext, receipts: unknown[]) {
  // 只补齐当前目录尚未登记的项。多个原生回执对同一短引用有冲突时不能由读取顺序决定。
  const registry = registries.get(request) ?? new TurnBindings();
  const discovered = candidates.get(request) ?? new Map<string, AnalysisCandidate>();
  const pending = new Map<string, {item: AnalysisCandidate; signed: string} | null>();
  let catalogs = 0;
  for (const raw of receipts) {
    const receipt = raw as {kind?: string; status?: string; plan?: AnalysisPlan; binding_map?: Record<string, string>};
    if (receipt?.kind === "analysis_catalog" && receipt.status === "succeeded") catalogs++;
    else if (receipt?.kind === "analysis_evidence" && receipt.status === "succeeded") {
      if (receipt.plan) registerAnalysisPlan(request, receipt.plan);
    } else if (receipt?.status !== "ok" || !["business_topic_read", "business_knowledge_search"].includes(receipt.kind ?? "")) continue;
    for (const key of Object.keys(receipt.binding_map ?? {})) {
      if (/^k\d+$/u.test(key)) registry.issued.add(key);
    }
    for (const [key, next] of receiptBindings(raw, registry.issued)) {
      const old = pending.get(key);
      const item = old === undefined ? next.item :
        old && old.signed === next.signed && combineCandidate(old.item, next.item);
      pending.set(key, item ? {item, signed:next.signed} : null);
    }
  }
  if (!catalogs && !pending.size && !registry.issued.size) return;
  for (const [key, entry] of pending) {
    if (!entry || registry.has(key)) continue;
    const code = "code:" + entry.item.code;
    if ((registry.get(code) ?? pending.get(code)?.signed) !== entry.signed) continue;
    registry.set(key, entry.signed);
  }
  for (const [key, entry] of pending) {
    if (!entry || !key.startsWith("code:") || registry.get(key) !== entry.signed || discovered.has(entry.item.code)) continue;
    const {item, signed} = entry;
    discovered.set(item.code, registry.get(item.binding_ref) === signed ? item : {...item, binding_ref:key});
  }
  candidates.set(request, discovered);
  registries.set(request, registry);
  rounds.set(request, Math.max(analysisDiscoveryRounds(request), catalogs));
}
export function catalogBindingView(
  request: AskMetricRequestContext, value: unknown, recovery?: QueryRecoveryCatalogSource,
  identity: "alias" | "code" = "alias",
): unknown {
  let registry = registries.get(request);
  if (!registry) {registry = new TurnBindings(); registries.set(request, registry);}
  const visit = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(visit);
    if (!item || typeof item !== "object") return item;
    const suggestion = "match_type" in item && item.match_type === "semantic";
    const descriptor = !suggestion && "binding_ref" in item && typeof item.binding_ref === "string" && !!item.binding_ref.trim();
    const codeKey = descriptor && "code" in item && typeof item.code === "string" ? "code:" + item.code : undefined;
    const priorSignature = codeKey && registry.get(codeKey);
    if (descriptor && "code" in item && typeof item.code === "string" && typeof item.binding_ref === "string") {
      if (!matchesBindingCode(item.binding_ref, item.code))
        throw new BusinessInputError("ANALYSIS_BINDING_INVALID", "plan", "目录引用与指标编码不一致，请重新检索。");
    }
    const modelKeys = new Set(["binding_ref", "code", "name", "unit", "aliases", "description", "explanation", "value_encoding", "value_policy", "source_value_encoding", "frequency", "quantity_kind", "business_direction", "methods", "match_type", "semantic_source", "semantic_status", "limitations", "analysis_hint", "value_basis", "base_name", "source_metric_code", "base_metric_code", "source_amount_base_code", "comparison_period"]);
    const output = Object.fromEntries(Object.entries(item).filter(([key, field]) =>
      (key !== "binding_ref" || descriptor) && (!descriptor || modelKeys.has(key) && field !== undefined && (field !== null || key === "unit"))).map(([key, field]) => {
      if (key !== "binding_ref" || typeof field !== "string") return [key, visit(field)];
      if (identity === "code" && "code" in item && typeof item.code === "string") return [key, "code:" + item.code];
      let alias = [...registry.entries()].find(([key, signed]) => /^k\d+$/.test(key) && signed === field)?.[0];
      if (!alias) {
        let next = 1;
        while (registry.has("k" + next) || registry.issued.has("k" + next)) next++;
        alias = `k${next}`;
        registry.set(alias, field);
      }
      return [key, alias];
    }));
    if (codeKey && descriptor && typeof item.binding_ref === "string") {
      if (typeof output.code === "string" && typeof output.name === "string" && typeof output.binding_ref === "string") {
        const discovered = candidates.get(request) ?? new Map<string, AnalysisCandidate>();
        const previous = discovered.get(output.code);
        const next = {...output, code:output.code, name:output.name, binding_ref:output.binding_ref,
          ...(recovery ? {query_recovery: recovery} : {})};
        const candidate = previous && priorSignature === item.binding_ref ? combineCandidate(previous, next) : next;
        if (!candidate)
          throw new BusinessInputError("ANALYSIS_BINDING_INVALID", "plan", "目录中同一指标的口径冲突，请核对正式目录。");
        discovered.set(output.code, candidate);
        candidates.set(request, discovered);
      }
      registry.set(codeKey, item.binding_ref);
    }
    return output;
  };
  return visit(value);
}

export function resolveCatalogBindings(request: AskMetricRequestContext, plan: AnalysisPlan): AnalysisPlan {
  return {...plan, steps: plan.steps.map(step => ({...step, metric_refs: step.metric_refs.map(ref => {
    // 已在本轮正式发现的完整编码可无歧义还原；不是重新猜测指标，也不放行任意编码。
    const discovered = registries.get(request)?.get(`code:${ref}`);
    if (discovered) return discovered;
    if (!/^k\d+$/.test(ref)) {
      if (/^ORG_/.test(ref)) throw new BusinessInputError("ANALYSIS_BINDING_INVALID", "plan",
        `metric_refs中的${ref}是指标编码，不是绑定引用。仅使用本轮analysis_catalog返回的k引用；尚未发现的指标先检索，预算不足时保留为明确缺口，不能反复提交编码。`);
      return ref; // 持久 Frame 中的正式签名保持兼容。
    }
    const signed = registries.get(request)?.get(ref);
    if (!signed) throw new BusinessInputError("ANALYSIS_BINDING_INVALID", "plan", "指标短引用不属于本轮目录结果，请重新analysis_catalog检索并使用其binding_ref，不能自行编造引用。");
    return signed;
  })}))};
}
