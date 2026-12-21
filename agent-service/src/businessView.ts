/** 授权及结果核验结束后，面向业务用户仅投影回答和展示附件。原始回执留在服务端。 */
type Fields = Record<string, unknown>;

function record(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Fields : undefined;
}

function pick(value: Fields, names: string[]): Fields {
  return Object.fromEntries(names.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}

function references(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  return value.map(item => pick(record(item) ?? {}, ["task_id", "run_id", "result_id", "source_scope_id", "historical"]));
}

function fact(value: unknown) {
  return pick(record(value) ?? {}, ["type", "fact_id", "task_id", "result_id", "run_id", "metric_name", "org_name", "date", "stat_date"]);
}

function facts(value: unknown) {
  if (Array.isArray(value)) return value.map(fact);
  return Object.fromEntries(Object.entries(record(value) ?? {}).map(([key, group]) => [
    key, Object.fromEntries(Object.entries(record(group) ?? {}).map(([date, item]) => [date, fact(item)])),
  ]));
}

const displayKinds = new Set([
  "metric_ask", "metric_query_structured", "metric_read", "metric_calculate",
  "business_report", "analysis_evidence", "business_overview", "semantic_results",
  "data_availability", "catalog_overview", "conversation_reply", "answer_present", "runtime_delivery",
]);

function attachment(value: unknown): Fields {
  const source = record(value) ?? {};
  if (source.protocol_version === 2) {
    const evidence = record(source.state)?.evidence;
    return {
      ...pick(source, ["protocol_version", "answer_selected", "pending_questions", "answer_receipts"]),
      ...(evidence ? {state: {evidence: attachment(evidence)}} : {}),
    };
  }
  // 知识检索、技能读取等内部工具既不返回类型，也不返回工具专用载荷。
  if (!displayKinds.has(String(source.kind))) {
    const feedback = record(source.semantic_task) ?? source;
    return { ...pick(feedback, ["pending_questions", "answer_receipts"]),
      ...(source.inquiry_summary_only === true ? {inquiry_summary_only: true} : {}) };
  }
  if (source.inquiry_summary_only === true) {
    // 完整查询明细、缺报名单和原计划留在受控回执，普通会话只读取已核验正文和状态。
    const out = pick(source, ["kind", "status", "inquiry_summary_only", "row_count", "error_code",
      "retryable", "partial_analysis", "delivery", "answer_selected", "public_answer", "outcome",
      "metric_names", "actual_dates", "analysis_date", "requested_date", "org_count"]);
    if (Array.isArray(source.org_codes)) out.org_count = new Set(source.org_codes).size;
    if (Array.isArray(source.metric_descriptors)) {
      out.metric_names = source.metric_descriptors.map(item => record(item)?.name).filter(Boolean);
    }
    const report = record(source.report);
    if (report) {
      const view = record(report.presentation);
      out.report = { ...pick(report, ["summary", "sections"]),
        ...(view ? {presentation: {...view, source_notices: [], limitations: []}} : {}) };
    }
    for (const key of ["query_execution", "data_availability"]) {
      const state = record(source[key]);
      if (state) out[key] = pick(state, ["status"]);
    }
    return out;
  }
  const out = pick(source, [
    "kind", "status", "task_id", "run_id", "result_id", "version", "operation_id", "answer_selected",
    "delivery", "outcome", "public_answer", "public_answer_blocks", "reply_type", "export_action",
    "columns", "rows", "row_count", "truncated", "error_code", "retryable", "clarification",
    "clarification_prompt", "time_variants", "org_codes", "run_refs", "partial_analysis",
    "narrative_repaired", "fallback_reason", "gaps", "pending_questions", "answer_receipts",
    "calculation_id", "inputs", "request", "mode", "items", "metric_count", "org_count", "org_names",
    "metric_names", "page", "page_size", "groups", "notice", "catalog", "total", "examples",
  ]);
  if (source.status === "succeeded") out.message = source.message;
  if (source.kind === "metric_calculate") out.results = source.results;
  if (source.kind === "semantic_results" && Array.isArray(source.results)) out.results = source.results.map(attachment);
  for (const key of ["tasks", "sources"]) if (source[key]) out[key] = references(source[key]);
  for (const key of ["query_execution", "data_availability"]) {
    const state = record(source[key]);
    if (state) out[key] = pick(state, ["status"]);
  }
  const semantic = record(source.semantic_task);
  if (semantic) out.semantic_task = pick(semantic, ["protocol_version", "pending_questions", "answer_receipts"]);
  const report = record(source.report);
  if (report) out.report = {
    ...pick(report, ["lineage", "summary", "sections", "charts", "presentation"]),
    plans: Array.isArray(report.plans)
      ? report.plans.map(plan => pick(record(plan) ?? {}, ["questions"])) : [],
  };
  // 保留任务、执行版本与业务标签，让实时问答和历史记录定位到同一份已保存 SQL。
  if (source.facts) out.facts = facts(source.facts);
  if (Array.isArray(source.evidence_items)) out.evidence_items = source.evidence_items.map(fact);
  const evidence = record(source.query_evidence);
  if (evidence) {
    const catalog = record(evidence.catalog);
    out.query_evidence = {
      logical_dsl: pick(record(evidence.logical_dsl) ?? {}, ["metrics", "orgs"]),
      query_dates: pick(record(evidence.query_dates) ?? {}, ["complete", "actual_dates"]),
      catalog: Object.fromEntries(["metrics", "organizations"].map(key => {
        const values = catalog?.[key];
        return [key, Array.isArray(values) ? values.map(item => pick(record(item) ?? {}, ["code", "name"])) : []];
      })),
    };
  }
  return out;
}

function resultKind(tool: unknown) {
  // 旧版计算失败回执可能没有 details，结算时仍需要识别计算类型。
  return tool === "metric_calculate" || tool === "analysis_calculate" ? "calculation" : "result";
}

function businessMessage(value: unknown) {
  const message = record(value) ?? {};
  const base = pick(message, ["role", "entry_id", "timestamp", "request_id"]);
  if (message.role === "user") return { ...base, text: message.text, answer_receipts: message.answer_receipts };
  if (message.role === "assistant")
    return { ...base, ...pick(message, ["text", "business_protocol", "error", "error_code", "retryable"]) };
  const details = attachment(message.details);
  const tool = resultKind(message.tool);
  if (tool === "result" && !Object.keys(details).length) return undefined;
  return { ...base, tool, tool_call_id: message.tool_call_id, is_error: message.is_error, details };
}

export function businessSnapshot(snapshot: Fields): Fields {
  const fields = pick(snapshot, ["session_id", "title", "created_at", "legacy", "running", "operation_id",
    "request_id", "answer_stream", "question_states"]);
  if (Array.isArray(snapshot.messages)) fields.messages = snapshot.messages.map(businessMessage).filter(Boolean);
  return fields;
}

export function businessEvent(type: string, data: Fields) {
  // 技术事件保留为心跳，避免长查询因无数据而被浏览器判为断流。
  if (["execution", "activity", "progress", "model_wait", "tool_start"].includes(type))
    return { event: "progress", data: {} };
  const ids = pick(data, ["operation_id", "request_id"]);
  if (type === "snapshot") return { event: type, data: businessSnapshot(data) };
  if (type === "accepted") return { event: type, data: { ...ids, snapshot: businessSnapshot(record(data.snapshot) ?? {}) } };
  if (type === "tool_end") {
    const result = businessMessage({ ...data, role: "tool", is_error: data.isError });
    if (!result) return { event: "progress", data: {} };
    return { event: type, data: { ...ids, ...pick(result, ["tool", "tool_call_id", "details"]),
      isError: data.isError, ...(data.answer ? {answer: businessMessage(data.answer)} : {}) } };
  }
  if (type === "run_terminal") return { event: type, data: { ...ids,
    ...pick(data, ["run_status", "answer_status", "error_code", "error_message", "retryable", "business_tasks"]),
  } };
  return { event: type, data: { ...ids, ...pick(data, ["text", "delta", "entry_id", "mode", "call_seq", "reason", "charts", "message", "code"]) } };
}
