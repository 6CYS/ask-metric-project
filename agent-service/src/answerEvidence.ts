import type { AnswerBlock } from "./backendClient.js";

/** 业务回执的确定性交付。正文、历史和重连共用；模型生成的事实不直接进入页面。 */
export interface BusinessEvidence {
  kind: string;
  retryable?: boolean;
  /** 只有指定能力成功才解决本条方法转交回执，其他中间成功不算。 */
  recovery_kind?: string;
  delivery?: "business_evidence_v1";
  status: string;
  task_id?: string | undefined;
  source_task_id?: string;
  result_id?: string | undefined;
  execution_turn_id?: string;
  result_reused?: boolean;
  row_count?: number | undefined;
  public_answer?: string | undefined;
  answer_policy?: "verified_overview_v1" | "overview_evidence_v2" | "verified_report_v1" | "general_analysis_evidence_v1";
  /** 结构化回答正文（后端渲染块），原样透传给前端；缺省时前端解析 public_answer */
  public_answer_blocks?: unknown;
  error_code?: string | undefined;
  clarification?: unknown;
}

export function businessEvidence(details: unknown): BusinessEvidence | undefined {
  if (!details || typeof details !== "object") return undefined;
  const semantic = details as {protocol_version?: number; state?: {evidence?: unknown}};
  if (semantic.protocol_version === 2) return businessEvidence(semantic.state?.evidence);
  const value = details as BusinessEvidence;
  if (typeof value.status !== "string") return undefined;
  if (value.kind === "metric_read" && !value.result_id && !["error", "failed"].includes(value.status.toLowerCase())) return undefined;
  if (value.delivery === "business_evidence_v1") return value;
  // 兼容已持久化的旧会话回执；新工具在注册处声明交付契约。
  return ["metric_ask", "metric_read", "metric_query_structured", "metric_catalog_overview", "data_availability", "metric_calculate",
    "business_overview", "business_report", "analysis_evidence", "business_topic_explanation"].includes(value.kind) ? value : undefined;
}

/** 复合步骤证据保留各自身份，不能只取批次最后一项。 */
export function businessEvidences(details: unknown): BusinessEvidence[] {
  if (!details || typeof details !== "object") return [];
  const value = details as {protocol_version?: number; state?: {evidence?: unknown}; kind?: string; results?: unknown[]};
  if (value.protocol_version === 2) return businessEvidences(value.state?.evidence);
  if (value.kind === "semantic_results") return (value.results ?? []).flatMap(businessEvidences);
  const evidence = businessEvidence(details); return evidence ? [evidence] : [];
}

/** 历史取证不产生新的报告义务；同轮中断恢复虽复用结果，仍须交付本轮分析。 */
export function isCurrentAnalysisEvidence(evidence: BusinessEvidence, operationId: string): boolean {
  return ["analysis_evidence", "business_overview"].includes(evidence.kind) && evidence.status === "succeeded"
    && (evidence.execution_turn_id ? evidence.execution_turn_id === operationId : evidence.result_reused !== true);
}

export function evidenceAnswer(evidence: BusinessEvidence): string {
  if (evidence.public_answer) return evidence.public_answer;
  if (evidence.status.toLowerCase() === "succeeded" && evidence.result_id) {
    return evidence.row_count === 0 ? "查询完成，暂无匹配数据。" : "查询完成，已读取对应结果，请查看数据明细。";
  }
  if (evidence.status === "clarification_required") {
    const clarification = evidence.clarification as { prompt?: string } | undefined;
    return clarification?.prompt ?? "请补充查询条件。";
  }
  if (["pending", "RUNNING"].includes(evidence.status)) return "本次查询结果尚未确认，请稍后回查原任务。";
  if (evidence.status === "unsupported") return "当前不支持该查询，请完整描述基础指标问题。";
  return "本次查询未取得可核验的结果，不能提供该条件下的数值。请确认条件后重试。";
}

/** 事实正文统一以后端确定性渲染的 message 为准（格式化、单位、日期口径的唯一实现）；仅当后端未给 message 时才走本地兜底拼接，兜底直接引用原始字符串，不做数值解析、单位换算或计算。 */
export function resultAnswer(result: { rows: Record<string, unknown>[]; row_count: number; truncated?: boolean | undefined; message?: string | null | undefined }): string {
  if (result.message) {
    return result.truncated ? `${result.message}（结果存在截断，完整结果请查看数据明细。）` : result.message;
  }
  if (!result.row_count) return "查询完成，暂无匹配数据。";
  if (result.rows.every(row => typeof row.available_period === "string")) {
    const groups = new Map<string, string[]>();
    for (const row of result.rows) {
      const label = `${String(row.org_name ?? row.org_code ?? "")}的${String(row.metric_name ?? row.metric_code ?? "")}`;
      const periods = groups.get(label) ?? [];
      periods.push(String(row.available_period));
      groups.set(label, periods);
    }
    return [...groups].map(([label, periods]) => `${label}有数据的期间：${periods.slice(0, 12).join("、")}。`).join("\n")
      + (result.truncated || result.row_count > 12 ? "更多期间请查看数据明细；当前展示可能未覆盖全部结果。" : "");
  }
  if (result.row_count > 3 || result.truncated) return `查询完成，已返回 ${result.row_count} 条记录，请查看数据明细${result.truncated ? "；结果存在截断" : ""}。`;
  if (!result.rows.every(row => row.org_name && row.metric_name && row.stat_date && row.metric_value !== undefined)) {
    return `查询完成，已返回 ${result.row_count} 条记录，请查看数据明细。`;
  }
  return result.rows.map(row => `${String(row.stat_date)}，${String(row.org_name)}的${String(row.metric_name)}${row.metric_value === null ? "暂无可用值" : `为${String(row.metric_value)}${String(row.unit ?? "")}`}。`).join("\n");
}

/**
 * 结构化回答正文的透传出口：后端给了 answer_blocks 就原样返回，
 * 截断时把 resultAnswer 同款截断提示以独立段落块追加在末尾；
 * 后端未给（null/缺省/空数组）时返回 undefined，由前端回退纯文本解析 public_answer。
 */
export function resultAnswerBlocks(result: { answer_blocks?: AnswerBlock[] | null | undefined; truncated?: boolean | undefined }): AnswerBlock[] | undefined {
  const blocks = result.answer_blocks;
  if (!blocks || blocks.length === 0) return undefined;
  if (!result.truncated) return blocks;
  return [...blocks, { type: "paragraph", segments: [{ text: "（结果存在截断，完整结果请查看数据明细。）", bold: false }] }];
}

/** 收集本轮所有步骤，重放同一结果去重；失败不能被较早成功回执覆盖。 */
export function combinedEvidenceAnswer(evidences: BusinessEvidence[]): string {
  return activeEvidence(evidences).map(evidenceAnswer).join("\n\n");
}

export function activeEvidence(evidences: BusinessEvidence[]): BusinessEvidence[] {
  const unique = new Map<string, BusinessEvidence>();
  for (const [index, item] of evidences.entries()) {
    // 为修改条件而读取的来源不是本轮目标答案；后续追问即使无数据也不能夹带来源旧值。
    if (item.kind === "metric_read" && item.task_id && evidences.slice(index + 1).some(next =>
      next.kind === "metric_ask" && next.source_task_id === item.task_id)) continue;
    if (item.retryable && item.recovery_kind && evidences.slice(index + 1).some(next =>
      next.kind === item.recovery_kind && next.status === "succeeded")) continue;
    // 可纠正参数失败被同工具后续成功明确解决时，不把旧提示作为最终失败交付。
    if (item.retryable && evidences.slice(index + 1).some(next => next.kind === item.kind && next.status === "succeeded")) continue;
    const calculation = (item as BusinessEvidence & {calculation_id?: string}).calculation_id;
    const key = calculation ?? `${item.kind}:${item.task_id ?? item.result_id ?? ""}:${evidenceAnswer(item)}`;
    unique.set(key, item);
  }
  return [...unique.values()];
}

export interface EvidenceReference {
  ref: string;
  evidence: BusinessEvidence;
  /** 本轮实际使用该运行的分析工具。只辅助选择原始回执，不作授权或计算依据。 */
  analysisUse?: { topic: boolean; cohort: boolean };
}

export function currentTurnMessages<T extends {role?: string}>(messages: readonly T[]): T[] {
  let start = messages.length - 1;
  while (start >= 0 && messages[start]?.role !== "user") start -= 1;
  return messages.slice(start + 1);
}

/** 引用由当前原生用户回合投影，压缩/重开不另存状态，也不能引用上一轮结果。 */
export function currentTurnEvidence(
  messages: { role?: string; details?: unknown; toolName?: string; isError?: boolean }[],
): EvidenceReference[] {
  const receipts = currentTurnMessages(messages).filter((message) => message.role === "toolResult");
  // 复用不产生新 e 编号，批量取证的主题标记只在外层。按运行身份关联，不修改历史原件。
  const topicRuns = new Set<string>();
  const cohortRuns = new Set<string>();
  for (const message of receipts) {
    if (message.isError) continue;
    const item = message.details as {
      status?: string; kind?: string; run_ref?: string; topic_execution?: { completed?: boolean };
      inquiry_primary_run_refs?: unknown; results?: unknown; plan?: { run_refs?: unknown };
    } | undefined;
    if (item?.status !== "succeeded") continue;
    if (message.toolName === "topic_query" && item.topic_execution?.completed === true) {
      if (typeof item.run_ref === "string") topicRuns.add(item.run_ref);
      if (Array.isArray(item.inquiry_primary_run_refs))
        for (const run of item.inquiry_primary_run_refs) if (typeof run === "string") topicRuns.add(run);
      if (Array.isArray(item.results))
        for (const child of item.results as unknown[]) {
          const result = child as {status?: unknown; run_ref?: unknown} | null;
          if (result?.status === "succeeded" && typeof result.run_ref === "string") topicRuns.add(result.run_ref);
        }
    }
    if (message.toolName === "analysis_cohort" && item.kind === "cohort_result" &&
        Array.isArray(item.plan?.run_refs))
      for (const run of item.plan.run_refs) if (typeof run === "string") cohortRuns.add(run);
  }
  const primaryRuns = new Set(
    receipts.flatMap(({ details }) => {
      const value = details as
        { kind?: string; status?: string; inquiry_primary_run_refs?: unknown } | undefined;
      return value &&
        ["inquiry_query_reuse", "semantic_results"].includes(value.kind ?? "") &&
        ["succeeded", "partial"].includes(value.status ?? "") &&
        Array.isArray(value.inquiry_primary_run_refs)
        ? value.inquiry_primary_run_refs.filter((ref): ref is string => typeof ref === "string")
        : [];
    }),
  );
  return receipts
    .flatMap((message) => businessEvidences(message.details))
    .map((evidence) => {
      const source = evidence as BusinessEvidence & {
        run_ref?: string;
        inquiry_scope_role?: "reference";
      };
      if (
        source.kind !== "analysis_evidence" ||
        !source.run_ref ||
        !primaryRuns.has(source.run_ref)
      )
        return evidence;
      // 同轮主查询复用参考结果时只投影用途，不改原始回执、不重查、不重新编号。
      const projected = { ...source };
      delete projected.inquiry_scope_role;
      return projected;
    })
    .map((evidence, index) => {
      const ref = `e${index + 1}`;
      const run = evidence.kind === "analysis_evidence" && "run_ref" in evidence && evidence.run_ref;
      if (typeof run !== "string") return {ref, evidence};
      const topic = topicRuns.has(run), cohort = cohortRuns.has(run);
      return topic || cohort ? {ref, evidence, analysisUse: {topic, cohort}} : {ref, evidence};
    });
}

export interface PresentedAnswer {
  kind: "answer_present";
  delivery: "business_answer_v1";
  status: "delivered";
  evidence_refs: string[];
  public_answer: string;
}

export function presentedAnswer(details: unknown): PresentedAnswer | undefined {
  if (!details || typeof details !== "object") return undefined;
  const value = details as PresentedAnswer;
  return value.kind === "answer_present" && value.delivery === "business_answer_v1"
    && value.status === "delivered" && typeof value.public_answer === "string"
    && Array.isArray(value.evidence_refs) ? value : undefined;
}
