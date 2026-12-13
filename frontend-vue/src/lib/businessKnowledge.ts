import type {
  BusinessKnowledgeItem,
  BusinessKnowledgePayload,
  QueryPlanDatePolicy,
  QueryPlanPolicy,
} from "@/types/api"

export type KnowledgeDraft = {
  revision: string
  version_number: number
  item: BusinessKnowledgeItem
}

export type KnowledgeHistory = {
  available: boolean
  revision: string
  skipped: number
  items: Array<Omit<KnowledgeDraft, "revision"> & { created_ms: number }>
}

export type BusinessKnowledgeForm = Omit<BusinessKnowledgePayload, "revision" | "metric_codes"> & {
  metric_codes: string[]
}

export const queryDateLabels: Record<QueryPlanDatePolicy, string> = {
  per_metric_latest: "各指标分别取最新日期",
  common_core_snapshot: "取最近共同统计日",
}

export const MAX_COMPARISON_PAIRS = 7

export function copyQueryPolicy(policy?: QueryPlanPolicy | null): QueryPlanPolicy {
  return {
    date_policy: policy?.date_policy ?? "per_metric_latest",
    single_org_date_policy: policy?.single_org_date_policy ?? null,
    core_metric_codes: [...(policy?.core_metric_codes ?? [])],
    rank_metric_codes: [...(policy?.rank_metric_codes ?? [])],
    compare_pairs: policy?.compare_pairs.map(([left, right]) => [left, right]) ?? [],
  }
}

export function hasCustomQueryPolicy(policy: QueryPlanPolicy): boolean {
  return (
    policy.date_policy !== "per_metric_latest" ||
    Boolean(policy.single_org_date_policy) ||
    policy.core_metric_codes.length > 0 ||
    policy.rank_metric_codes.length > 0 ||
    policy.compare_pairs.length > 0
  )
}

export function knowledgePayload(
  form: Omit<BusinessKnowledgePayload, "revision">,
  revision: string,
): BusinessKnowledgePayload {
  const text = (value: string, label: string, max: number) => {
    const trimmed = value.trim()
    if (!trimmed) throw new Error(`请填写${label}。`)
    if ([...trimmed].length > max) throw new Error(`${label}不能超过 ${max} 字。`)
    return trimmed
  }
  const isPlan = form.batch_query_enabled === true
  const title = text(form.title, isPlan ? "方案名称" : "标题", 200)
  const content = text(form.text, isPlan ? "适用场景与回答说明" : "知识内容", 8000)
  if (!revision)
    throw new Error(isPlan ? "请先重新读取查询方案，再保存。" : "请先重新读取业务知识，再保存。")
  const codes = [...new Set((form.metric_codes ?? []).map((code) => code.trim()).filter(Boolean))]
  if (isPlan && (codes.length < 1 || codes.length > 24))
    throw new Error("查询方案须关联 1 至 24 个指标。")
  const policy = isPlan ? form.query_policy : null
  if (policy) {
    if (policy.compare_pairs.length > MAX_COMPARISON_PAIRS)
      throw new Error(`每个方案最多添加 ${MAX_COMPARISON_PAIRS} 组比较指标。`)
    const groups = new Set<string>()
    for (const [left, right] of policy.compare_pairs) {
      if (!left || !right || left === right) throw new Error("每个比较组须选择两个不同的查询指标。")
      const group = JSON.stringify([left, right])
      if (groups.has(group)) throw new Error("相同顺序的比较组只需配置一次。")
      groups.add(group)
    }
  }
  return {
    title,
    text: content,
    enabled: form.enabled,
    revision,
    ...(form.batch_query_enabled !== undefined
      ? { batch_query_enabled: form.batch_query_enabled }
      : {}),
    metric_codes: codes,
    // 旧方案无规则时显式清空；省略该字段会保留当前版本的规则。
    ...(isPlan && form.query_policy !== undefined ? { query_policy: policy } : {}),
  }
}
