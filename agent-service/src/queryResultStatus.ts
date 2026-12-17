const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const list = (v: unknown) => (Array.isArray(v) ? v.map(object) : []);
const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);

export function topicBindingGaps(input: unknown): string[] {
  const topic = object(object(input).topic_execution);
  const required = new Set(Array.isArray(topic.required_metric_codes) ? topic.required_metric_codes : []);
  const unbound = Array.isArray(topic.unbound_metric_codes) ? topic.unbound_metric_codes : [];
  return unbound.filter((code): code is string => typeof code === "string" && required.has(code));
}

/** complete/partial_analysis 属于结果完整性；执行终态只认回执和实际未执行边界。 */
export function queryResultStatus(input: unknown) {
  const source = object(input),
    execution = object(source.query_execution),
    tasks = list(source.tasks),
    topic = object(source.topic_execution);
  const failed = Math.max(
    count(execution.failed_queries),
    tasks.filter((t) => ["failed", "unsupported"].includes(String(t.status))).length,
  );
  const unfinished = Math.max(
    count(execution.unfinished_queries),
    topicBindingGaps(source).length,
    list(source.inquiry_issues).length,
    tasks.filter((t) => !["succeeded", "failed", "unsupported"].includes(String(t.status))).length,
    Array.isArray(source.unavailable_target_metric_codes)
      ? source.unavailable_target_metric_codes.length
      : 0,
    Array.isArray(source.unresolved_metrics) ? source.unresolved_metrics.length : 0,
    Array.isArray(source.unavailable_target_metrics) ? source.unavailable_target_metrics.length : 0,
    list(source.coverage_checks).filter(
      (check) => Array.isArray(check.gaps) && check.gaps.length > 0,
    ).length,
    Array.isArray(object(source.query_progress).pending_metric_codes)
      ? (object(source.query_progress).pending_metric_codes as unknown[]).length
      : 0,
    source.unresolved_org_notice || source.catalog_service_notice ? 1 : 0,
  );
  const truncated =
    execution.truncated === true ||
    source.truncated === true ||
    tasks.some((t) => t.truncated === true);
  const hasSuccess =
    tasks.some((t) => t.status === "succeeded") ||
    list(source.coverage_checks).length > 0 ||
    topic.completed === true ||
    (Array.isArray(topic.completed_metric_codes) && topic.completed_metric_codes.length > 0);
  const status =
    failed || unfinished || truncated
      ? hasSuccess || execution.status === "completed" || execution.status === "partial"
        ? "partial"
        : failed
          ? "failed"
          : "not_executed"
      : ["completed", "partial", "failed", "not_executed", "unknown"].includes(
            String(execution.status),
          )
        ? String(execution.status)
        : hasSuccess
          ? "completed"
          : ["failed", "unsupported"].includes(String(source.status))
            ? "failed"
            : "unknown";
  return {
    status,
    failed,
    unfinished,
    truncated,
    data_status:
      typeof object(source.data_availability).status === "string"
        ? String(object(source.data_availability).status)
        : "unknown",
  };
}

/** 主查询和专题共用实际执行回执。部分批次只认可有成功任务且无失败任务的指标。 */
export function queryExecutionProgress(input: unknown, metrics: readonly string[]) {
  const {query_execution, tasks, status, truncated, inquiry_issues, coverage_checks} = object(input);
  // 目录缺项和未解析机构另有缺口记录，不应导致已执行的指标反复取数。
  const execution = queryResultStatus({query_execution, tasks, status, truncated, inquiry_issues, coverage_checks});
  const incomplete = execution.status !== "completed" && execution.status !== "unknown";
  const good = new Set<string>(), pending = new Set<string>();
  if (incomplete) {
    for (const task of list(tasks)) {
      const codes = object(task.request).metric_codes;
      const succeeded = task.status === "succeeded" && task.truncated !== true;
      if (!Array.isArray(codes) || !codes.length) {
        if (!succeeded) {good.clear(); break;}
        continue;
      }
      for (const code of codes) if (typeof code === "string") (succeeded ? good : pending).add(code);
    }
  }
  // 没有可定位的失败任务时，不能仅因看到部分成功行而认定其他任务已执行。
  const completed = new Set(metrics.filter(code => !incomplete ||
    execution.status === "partial" && pending.size && good.has(code) && !pending.has(code)));
  return {incomplete, failed: execution.failed > 0 || execution.status === "failed", completed, pending: metrics.filter(code => !completed.has(code))};
}
