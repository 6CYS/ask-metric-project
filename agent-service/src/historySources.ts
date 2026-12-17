import {isDeepStrictEqual as equal} from "node:util";
import {isInquiryScope, readInquiryTargetSnapshot, type InquiryTargetSnapshot} from "./inquiry/target.js";
import type {PendingQuestion, QuestionBinding} from "./semantic-task/questions.js";

export interface HistoryQuestionSource {question_id: string; version: number; option_ids: string[]; selected: boolean}
export interface HistoryQuestionReader {
  conversationId?(): Promise<string | undefined>;
  question(questionId: string, version?: number): Promise<{question: PendingQuestion; binding: QuestionBinding} | undefined>;
}
/** 历史、快照和实时回执共用的权限来源提取。正文快照只是展示，不是授权票据。 */
export interface HistorySources {
  tasks: Map<string, string | undefined>;
  evidenceTasks: Set<string>;
  requiredRows: Map<string, number>;
  sampleTasks: Set<string>;
  failedTasks: Map<string, "status_only" | "unverifiable">;
  organizationScopes: string[][];
  questions: HistoryQuestionSource[];
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const absent = (value: unknown): boolean => value === null || value === undefined;
const queryKinds = new Set(["metric_query_structured", "metric_ask", "metric_read"]);
const targetKeys = ["inquiry_target_snapshot", "inquiry_target_candidate", "inquiry_admission_snapshot"];
const factKeys = ["rows", "sample_rows", "sample_counts", "facts", "comparisons"];
const hasFacts = (value: Record<string, unknown>) => factKeys.some(key => Array.isArray(value[key]));

/** Python 失败任务只带 unknown，不允许用失败标记掩盖结果或事实。 */
function failedTaskId(value: unknown): string | undefined {
  const source = object(value);
  if (source?.status !== "failed" || typeof source.task_id !== "string" || !source.task_id.trim()
    || !absent(source.result_id) || source.truncated
    || !Object.keys(source).every(key => ["task_id", "status", "request", "error_code", "truncated",
      "result_id", "diagnostic", "data_availability"].includes(key))) return;
  if (source.data_availability !== undefined) {
    const availability = object(source.data_availability);
    if (availability?.status !== "unknown" || Object.keys(availability).length !== 1) return;
  }
  return source.task_id;
}

/** 只有无结果、无事实的正式分析尝试可单独展示执行状态，回执原文仍须屏蔽。 */
export function emptyAnalysisFailure(value: unknown): boolean {
  const node = object(value);
  if (!node || !["analysis_evidence", "business_report"].includes(String(node.kind)) || node.status !== "succeeded"
    || !Array.isArray(node.tasks) || !node.tasks.length || !Array.isArray(node.rows) || node.rows.length
    || node.row_count !== 0 || !absent(node.result_id) || !absent(node.result) || node.truncated || node.facts_truncated) return false;
  const failed = new Set<string>();
  for (const value of node.tasks) {
    const id = failedTaskId(value);
    if (!id) return false;
    failed.add(id);
  }
  return Array.isArray(node.evidence_items) && node.evidence_items.every(value => {
    const item = object(value);
    return item?.type === "gap" && Object.keys(item).every(key => ["ref", "type", "display", "missing_task_id"].includes(key))
      && (item.missing_task_id === undefined || typeof item.missing_task_id === "string" && failed.has(item.missing_task_id));
  }) && ["facts", "sample_rows", "sample_counts", "table_rows", "observations", "comparisons", "results", "payloads"].every(key =>
    node[key] === undefined || Array.isArray(node[key]) && !node[key].length)
    && (node.fact_count === undefined || node.fact_count === 0);
}

/** 只在投影受限回合时使用。被排除的项、参照项也要鉴权，但不生成明细入口。 */
interface ReceiptSelection {tasks: Set<string>; failed: boolean; runs: Record<string, unknown>[]}
export type HistorySelections = WeakMap<object, ReceiptSelection>;

// 只在报告的前置失败位置接纳声明。它必须能由此前接纳的目标生成，不能提供任何结果或授权。
function matchesCoverage(value: unknown, target: InquiryTargetSnapshot): boolean {
  const coverage = object(value);
  const strings = (items: unknown): items is string[] => Array.isArray(items) &&
    items.every(item => typeof item === "string" && item.trim()) && new Set(items).size === items.length;
  const {codes, names, unresolved_names} = target.organizations;
  if (!coverage || coverage.target_ref !== target.ref || coverage.complete !== false ||
      !equal(coverage.requested_time, target.time) ||
      !Object.keys(coverage).every(key => ["target_ref", "complete", "requested_time", "required_observations",
        "covered_org_codes", "missing_org_codes", "missing_org_names", "missing_queries", "common_run_ref", "common_run_refs"].includes(key)) ||
      coverage.common_run_ref !== undefined && typeof coverage.common_run_ref !== "string" ||
      coverage.common_run_refs !== undefined && !strings(coverage.common_run_refs)) return false;
  const missing = coverage.missing_org_codes;
  if (!strings(missing) || !missing.length || !missing.every(code => codes.includes(code)) ||
      !equal(coverage.covered_org_codes, codes.filter(code => !missing.includes(code))) ||
      !equal(coverage.missing_org_names, [...new Set([...missing.map(code => names[codes.indexOf(code)]), ...unresolved_names ?? []])]) ||
      !Array.isArray(coverage.missing_queries) || coverage.missing_queries.length !== missing.length) return false;
  const time = target.time;
  const days = time.date_selection === "exact" ? time.dates?.length ? [...new Set(time.dates)].sort()
    : time.start && time.start === time.end ? [time.start] : undefined : undefined;
  const observations = coverage.required_observations ?? [];
  if (!Array.isArray(observations) || target.required_metrics && observations.length !== target.required_metrics.length) return false;
  for (const [index, raw] of observations.entries()) {
    const item = object(raw);
    const goal = target.required_metrics?.[index];
    if (!item || !Object.keys(item).every(key => ["metric_code", "org_codes", "dates", "comparisons", "aggregate", "ranking", "comparison_role", "comparison_basis", "relation"].includes(key)) ||
        typeof item.metric_code !== "string" || !item.metric_code.trim() ||
        !equal(item.org_codes, goal?.org_codes ?? codes) || !equal(item.dates, days) ||
        item.comparison_basis !== goal?.comparison_basis || item.comparison_role !== goal?.comparison_role || item.relation !== goal?.relation ||
        item.ranking !== undefined && item.ranking !== true ||
        item.aggregate !== (target.organizations.scope && !goal?.org_codes ? true : undefined) ||
        goal && (item.metric_code !== goal.metric_code || !equal(item.comparisons, goal.comparisons)) ||
        item.comparisons !== undefined && (!strings(item.comparisons) || !item.comparisons.length ||
          !item.comparisons.every(period => ["mom","yoy","ytd"].includes(period)))) return false;
  }
  return coverage.missing_queries.every((raw, index) => {
    const query = object(raw), code = missing[index];
    if (!query || !code || query.org_code !== code || query.org_name !== names[codes.indexOf(code)] ||
        !Object.keys(query).every(key => ["org_code", "org_name", "time", "metric_codes", "missing_comparisons"].includes(key)) ||
        query.metric_codes !== undefined && (!strings(query.metric_codes) || !query.metric_codes.length ||
          target.required_metrics && !query.metric_codes.every(metric => target.required_metrics?.some(goal =>
            goal.metric_code === metric && (!goal.org_codes || goal.org_codes.includes(code)))))) return false;
    if (query.missing_comparisons !== undefined && (!Array.isArray(query.missing_comparisons) ||
        !query.missing_comparisons.every(rawGap => {
          const gap = object(rawGap);
          return gap && Object.keys(gap).length === 2 && strings(gap.periods) && gap.periods.length &&
            gap.periods.every(period => observations.some(raw => {
              const item = object(raw);
              return item?.metric_code === gap.metric_code && strings(item?.org_codes) && item.org_codes.includes(code) &&
                strings(item.comparisons) && item.comparisons.includes(period);
            }));
        }))) return false;
    if (equal(query.time, time)) return true;
    const dates = object(query.time)?.dates;
    return !!time.dates && strings(dates) && !!dates.length && dates.every(day => days?.includes(day)) &&
      equal(query.time, {date_selection: "exact", start: dates[0], end: dates.at(-1), dates});
  });
}

/** 复用标志本身不授予跨操作读取权。只有回读工具能保留原查询的操作身份。 */
export function verifyReceiptIdentity(tool: string, value: unknown, operation: string | undefined,
    unavailable: () => never, conversation?: string): void {
  const receipt = object(value);
  if (!receipt) return;
  if (conversation && receipt.conversation_id && receipt.conversation_id !== conversation) unavailable();
  const read = tool === "analysis_read" && receipt.kind === "analysis_evidence" && receipt.result_reused === true;
  if (operation && !read && (receipt.execution_turn_id && receipt.execution_turn_id !== operation ||
      receipt.scope_id && receipt.scope_id !== operation ||
      receipt.inquiry_admission_snapshot && object(receipt.inquiry_admission_snapshot)?.operationId !== operation ||
      receipt.inquiry_target_snapshot && object(receipt.inquiry_target_snapshot)?.operationId !== operation)) unavailable();
  if (receipt.kind === "semantic_results") for (const group of [receipt.results, receipt.payloads]) {
    if (group === undefined) continue;
    for (const nested of Array.isArray(group) ? group : [group])
      verifyReceiptIdentity(tool, nested, operation, unavailable, conversation);
  }
}

function verifyObservationOwners(receipt: Record<string, unknown>, tasks: unknown[],
    requiredRows: Map<string, number>, sampleTasks: Set<string>, unavailable: () => never, projectFailures: boolean) {
  const mixed = tasks.some(failedTaskId);
  const owners = new Set(tasks.map(object).filter(task => task && task.status !== "failed").map(task => task?.task_id));
  const items = Array.isArray(receipt.evidence_items) ? receipt.evidence_items.map(object) : [];
  const facts = items.filter(item => item?.type === "fact");
  const ids = new Set<unknown>(), refs = new Set<unknown>();
  if (Array.isArray(receipt.facts) && receipt.facts.length) unavailable();
  const unique = new Set<string>();
  const ownersByRef = new Map<unknown, string>();
  for (const atom of items) {
    if (!atom) unavailable();
    if (typeof atom.ref === "string") {
      if (!atom.ref || unique.has(atom.ref)) unavailable();
      unique.add(atom.ref);
    }
    // 分析原子没有单独的任务/结果凭据，不能自带另一套身份。
    if (!absent(atom.task_id) || !absent(atom.result_id)) unavailable();
    if (atom.type === "calculation" && ![atom.input_refs, atom.input_fact_refs]
      .some(inputs => Array.isArray(inputs) && inputs.length)) unavailable();
    if (atom.type === "gap" && (atom.value !== undefined || atom.fact_id !== undefined || atom.result_id !== undefined)) unavailable();
    if (atom.type !== "fact" && atom.fact_id === undefined) continue;
    if (!mixed && atom.fact_id === undefined) continue;
    const match = typeof atom.fact_id === "string" && /^fact:([^:]+):(0|[1-9]\d*):(metric_value|current_value|base_value)$/.exec(atom.fact_id);
    if (!match || !match[1] || !owners.has(match[1]) || !Number.isSafeInteger(Number(match[2]) + 1) ||
        atom.type !== "fact" || ids.has(atom.fact_id)) unavailable();
    const task = match[1];
    ownersByRef.set(atom.ref, task);
    requiredRows.set(task, Math.max(requiredRows.get(task) ?? 0, Number(match[2]) + 1));
    ids.add(atom.fact_id);
    if (typeof atom.ref === "string") refs.add(atom.ref);
  }
  if (receipt.sample_counts !== undefined) {
    if (!Array.isArray(receipt.sample_counts) || receipt.complete !== true || mixed ||
        !Array.isArray(receipt.org_codes) || !Array.isArray(receipt.actual_dates) ||
        ["withdrawn_refs", "inquiry_issues", "scope_gap_org_codes"].some(key =>
          receipt[key] !== undefined && !(Array.isArray(receipt[key]) && !receipt[key].length)) ||
        tasks.some(raw => object(raw)?.status !== "succeeded" || object(raw)?.truncated !== false)) unavailable();
    const target = new Set(receipt.org_codes);
    if (!target.size || target.size !== receipt.org_codes.length) unavailable();
    const seen = new Set<unknown>();
    for (const raw of receipt.sample_counts) {
      const sample = object(raw);
      if (!sample || Object.keys(sample).some(key =>
        !["ref","input_refs","metric_code","date","unit","value"].includes(key)) ||
        !Array.isArray(sample.input_refs) || sample.unit !== "家" || seen.has(sample.ref) ||
        typeof sample.date !== "string" || !receipt.actual_dates.includes(sample.date) ||
        typeof sample.metric_code !== "string" || !sample.metric_code ||
        !sample.input_refs.length || sample.ref !== sample.input_refs[0] ||
        !sample.input_refs.every(ref => refs.has(ref))) unavailable();
      seen.add(sample.ref);
      const covered = new Map<unknown, Set<string>>();
      let latest = false;
      for (const value of tasks) {
        const task = object(value), spec = object(task?.request), time = object(spec?.time);
        if (!spec || !time || !Array.isArray(spec.metric_codes) || !spec.metric_codes.includes(sample.metric_code) ||
            !Array.isArray(spec.org_codes) || typeof task?.task_id !== "string") continue;
        if (time.preset === "latest") {
          if (spec.selection !== "latest" || typeof time.as_of !== "string" || sample.date > time.as_of ||
              time.start || time.end || time.dates) continue;
        } else if (typeof time.start !== "string" || typeof time.end !== "string" ||
            sample.date < time.start || sample.date > time.end ||
            time.dates && (!Array.isArray(time.dates) || !time.dates.includes(sample.date))) continue;
        latest ||= spec.selection === "latest" || spec.selection === "latest_in_range";
        sampleTasks.add(task.task_id);
        for (const code of spec.org_codes) {
          const owners = covered.get(code) ?? new Set<string>();
          owners.add(task.task_id);
          covered.set(code, owners);
        }
      }
      if (!equal(target, new Set(covered.keys()))) unavailable();
      const group = new Map<unknown, {ref: unknown, value: unknown}>();
      for (const fact of facts) {
        if (fact?.role !== "current" || fact.value === null || fact.value === undefined ||
            fact.metric_code !== sample.metric_code || fact.date !== sample.date) continue;
        const owner = ownersByRef.get(fact.ref);
        if (!owner || !covered.get(fact.org_code)?.has(owner) ||
            typeof fact.fact_id !== "string" || fact.fact_id.endsWith(":base_value")) unavailable();
        const prior = group.get(fact.org_code);
        if (prior && prior.value !== fact.value) unavailable();
        if (!prior) group.set(fact.org_code, {ref: fact.ref, value: fact.value});
      }
      if (sample.value !== group.size || latest && group.size !== target.size ||
          !equal(sample.input_refs, Array.from(group.values(), item => item.ref))) unavailable();
    }
  }
  // 后端的计算和观察可引用原始事实 ID 或本回执的引用。缺口和失效的计算不能成为新依据。
  const observations = Array.isArray(receipt.observations) ? receipt.observations.map(object) : [];
  const derived = [...items, ...observations];
  for (const atom of derived) {
    if (!atom) unavailable();
    for (const key of ["input_fact_refs", "fact_refs", "comparison_fact_refs"]) {
      const inputs = atom[key];
      if (inputs !== undefined && (!Array.isArray(inputs) || !inputs.every(id => ids.has(id)))) unavailable();
    }
    if (atom.type === "calculation" && Array.isArray(atom.input_fact_refs) && atom.input_fact_refs.length &&
        typeof atom.ref === "string" && atom.input_refs === undefined) refs.add(atom.ref);
  }
  if (mixed || ids.size) for (const atom of derived) {
    if (atom?.input_refs === undefined) continue;
    if (!Array.isArray(atom.input_refs) || !atom.input_refs.every(ref => refs.has(ref))) unavailable();
    // 已签发的增幅差可作为后续判断的输入，不能循环引用或从缺口派生。
    if (atom.type === "calculation" && atom.input_refs.length && typeof atom.ref === "string") refs.add(atom.ref);
  }
  // 历史混合失败强制走受限投影，只从后台的新授权结果重建明细，完全不使用缓存行。
  // 模型没有这个投影出口，进入上下文前必须核对每一行。
  if (Array.isArray(receipt.rows) && !(mixed && projectFailures)) {
    if ((mixed || ids.size) && receipt.rows.length !== facts.length) unavailable();
    for (const [index, raw] of receipt.rows.entries()) {
      const row = object(raw), atom = facts[index];
      if (!row || row.task_id !== undefined && !owners.has(row.task_id) ||
          row.fact_id !== undefined && row.fact_id !== atom?.fact_id) unavailable();
      if ((mixed || ids.size) && (!atom || atom.org_code !== row.org_code || atom.metric_code !== row.metric_code ||
          atom.date !== row.stat_date || atom.display !== row.metric_value)) unavailable();
    }
  }
}

/** 不认识的事实容器、缺引用和同一来源的冲突均失败关闭；不会执行查询 SQL。 */
export function historySources(values: unknown[], unavailable: () => never, selections?: HistorySelections,
  liveTargets = new Map<string, InquiryTargetSnapshot>()): HistorySources {
  const tasks = new Map<string, string | undefined>(), organizationScopes: string[][] = [], questions: HistoryQuestionSource[] = [];
  const evidenceTasks = new Set<string>(), sampleTasks = new Set<string>(), requiredRows = new Map<string, number>();
  const failedTasks: HistorySources["failedTasks"] = new Map(), resultTasks = new Set<string>();
  let referencesSeen = 0;
  const text = (value: unknown): string => typeof value === "string" && value.trim() ? value : unavailable();
  const add = (task: unknown, result?: unknown, use?: "status_only" | "unverifiable" | "history_reference"): {task: string; result?: string} => {
    const taskId = text(task), resultId = result === undefined || result === null ? undefined : text(result);
    const old = tasks.get(taskId);
    // 当前后端每个任务仅保存一份禁止覆盖的 ResultArtifact；task.version 不是结果版本。
    // 旧记录若声称同一任务有多份 result，现有端点无法逐份查证，不能借最新范围放行旧事实。
    if (old && resultId && old !== resultId) unavailable();
    tasks.set(taskId, resultId ?? old);
    if (use === "status_only" || use === "unverifiable") {
      if (failedTasks.get(taskId) !== "unverifiable") failedTasks.set(taskId, use);
    } else if (use !== "history_reference") resultTasks.add(taskId);
    referencesSeen += 1;
    return {task: taskId, ...(resultId ? {result: resultId} : {})};
  };
  const collectQuestions = (node: Record<string, unknown>): void => {
    const addQuestion = (value: unknown, rawOptions: unknown, selected: boolean) => {
      const question = object(value); if (!question || !Number.isInteger(question.version) || Number(question.version) <= 0) unavailable();
      if (!Array.isArray(rawOptions)) unavailable();
      const optionIds = (rawOptions as unknown[]).map(option => {
        const item = object(option); if (!item) unavailable();
        return text(item.option_id);
      });
      if (!optionIds.length || new Set(optionIds).size !== optionIds.length) unavailable();
      questions.push({question_id: text(question.question_id), version: Number(question.version), option_ids: optionIds, selected});
    };
    if (node.pending_questions !== undefined) {
      if (!Array.isArray(node.pending_questions)) unavailable();
      for (const question of node.pending_questions as unknown[]) {
        const field = object(object(question)?.scope)?.field;
        if (field === "metrics") continue;
        if (field !== "organizations" && field !== "comparison_organizations") unavailable();
        addQuestion(question, object(question)?.options, false);
      }
    }
    if (node.answer_receipts !== undefined) {
      if (!Array.isArray(node.answer_receipts)) unavailable();
      for (const receipt of node.answer_receipts as unknown[]) {
        const selected = object(receipt)?.selected_options;
        if (Array.isArray(selected) && selected.length) addQuestion(receipt, selected, true);
        else if (selected !== undefined && !Array.isArray(selected)) unavailable();
      }
    }
  };
  type Context = {kind?: string | undefined; task?: string; result?: string; scope?: string[]; reusedSource?: boolean};
  const collect = (value: unknown, context: Context = {}, selected?: ReceiptSelection): void => {
    if (Array.isArray(value)) {for (const item of value) collect(item, context); return;}
    const node = object(value); if (!node) return;
    if (node.answer_selected === false || node.inquiry_scope_role === "reference") selected = undefined;
    // 排除的机构不在结果行内，公开答复及目标快照仍可能展示其身份。
    const omitted = new Set<string>();
    for (const members of [node.inquiry_scope, ...targetKeys.map(key => object(node[key])?.organizations)]) {
      const scope = object(object(members)?.scope);
      if (scope?.exclude_codes === undefined) continue;
      if (scope.kind !== "authorized_cohort" || !Array.isArray(scope.exclude_codes)) unavailable();
      for (const code of scope.exclude_codes as unknown[]) omitted.add(text(code));
    }
    if (omitted.size) organizationScopes.push([...omitted]);
    // 浏览器副本携带原语义回执；两份表示必须逐一检查，不能只检查外层的最后一个结果。
    if (node.semantic_task !== undefined) collect(node.semantic_task);
    if (node.protocol_version === 2) {
      collectQuestions(node);
      collect(object(node.state)?.evidence);
      if (node.direct_answer !== undefined) collectSnapshot(node.direct_answer);
      return;
    }
    const kind = typeof node.kind === "string" ? node.kind : context.kind;
    if (["business_overview", "analysis_evidence", "business_report"].includes(kind ?? "") && node.status === "succeeded") {
      if (!Array.isArray(node.org_codes) || !node.org_codes.length || !node.org_codes.every(code => typeof code === "string" && code)) unavailable();
      organizationScopes.push(node.org_codes as string[]); referencesSeen++;
      if (!Array.isArray(node.tasks)) unavailable();
      if (kind === "analysis_evidence") verifyObservationOwners(node, node.tasks, requiredRows, sampleTasks, unavailable, !!selections);
      // 计划被拒绝或超额时可无任务，但不能附带观测值。
      const hasObservations = kind === "analysis_evidence" && (Number(node.row_count) > 0 ||
          [node.rows, node.evidence_items, node.observations].some(items => Array.isArray(items) &&
            items.some(item => object(item)?.type !== "gap")));
      if (hasObservations && !node.tasks.some(value => object(value)?.status !== "failed" && object(value)?.task_id))
        unavailable();
      // 同批存在独立的成功任务时，整份缓存仍受限，只能投影后端重新核实的结果引用。
      const mixed = (kind === "analysis_evidence" || kind === "business_report")
        && node.tasks.some(value => object(value)?.status === "succeeded")
        && node.tasks.every(value => object(value)?.status === "succeeded" || failedTaskId(value));
      // 批次复用仅保存来源身份，不包含完整回执的 rows、row_count、evidence_items。
      const reusedFailure = context.reusedSource && kind === "analysis_evidence"
        && Object.keys(node).every(key => ["kind", "status", "org_codes", "inquiry_scope", "tasks"].includes(key))
        && node.tasks.every(failedTaskId);
      const statusOnly = mixed || reusedFailure || emptyAnalysisFailure(node);
      if (kind === "analysis_evidence" && !context.reusedSource && node.tasks.length &&
          node.tasks.every(value => object(value)?.status === "succeeded")) selected?.runs.push(node);
      for (const value of node.tasks as unknown[]) {
        const source = object(value); if (!source) unavailable();
        const failure = source.status === "failed" ? (statusOnly ? "status_only" : "unverifiable") : undefined;
        const ref = add(source.task_id, source.result_id, failure);
        if (hasObservations && !failure) evidenceTasks.add(ref.task);
        if (selected && failure) selected.failed = true;
        if (source.status === "succeeded" && source.answer_selected !== false && source.inquiry_scope_role !== "reference")
          selected?.tasks.add(ref.task);
      }
      return;
    }
    if (kind === "session_history_read" && node.status === "ok" || kind === "conversation_reply" && node.status === "answered"
      || kind === "runtime_delivery" && node.status === "delivered") {
      // 原生回读正文也可能含旧数值，必须携带被读取回合的来源；旧无来源回执不能成为权限旁路。
      const sources = object(node.history_sources);
      if (!sources || !Array.isArray(sources.tasks) || !Array.isArray(sources.organizationScopes)) unavailable();
      for (const source of sources.tasks as unknown[]) {
        const ref = object(source); if (!ref) unavailable();
        // 无结果 ID 的历史引用仅标出读过的任务。若同轮明确核实为空失败，只能交付状态。
        add(ref.task_id, ref.result_id, absent(ref.result_id) ? "history_reference" : undefined);
      }
      for (const scope of sources.organizationScopes as unknown[]) {
        if (!Array.isArray(scope) || !scope.length || !scope.every(code => typeof code === "string" && code)) unavailable();
        organizationScopes.push(scope as string[]); referencesSeen += 1;
      }
      return;
    }
    if (kind === "semantic_results") {
      if (!Array.isArray(node.results) || !node.results.length) unavailable();
      for (const result of node.results as unknown[]) {
        if (!object(result)) unavailable();
        const before = referencesSeen;
        collect(result, {}, selected);
        if (["succeeded", "SUCCEEDED"].includes(String(node.status)) && referencesSeen === before) unavailable();
      }
      // payloads 是原生正文中的冗余事实，仍需校验，不能成为隐藏的失权来源。
      if (node.payloads !== undefined) collect(node.payloads);
      return;
    }
    const success = ["succeeded", "SUCCEEDED"].includes(String(node.status));
    // 正常失败回执也携带 rows:[]；它没有可复核结果，不能要求 FAILED 任务变成 SUCCEEDED 才允许续问。
    // 成功零行仍须鉴权；失败夹带非空事实、正计数或截断标记时也不能跳过。
    const emptyQueryFailure = queryKinds.has(kind ?? "") && !context.task
      && ["failed", "FAILED", "error", "ERROR", "cancelled", "CANCELLED", "aborted"].includes(String(node.status))
      && factKeys.every(key => node[key] === undefined || Array.isArray(node[key]) && node[key].length === 0)
      && ["row_count", "fact_count"].every(key => node[key] === undefined || node[key] === 0)
      && !node.truncated && !node.facts_truncated;
    let childContext: Context = context;
    if (emptyQueryFailure) {
      childContext = {kind};
    } else if (queryKinds.has(kind ?? "") && (success || hasFacts(node) || context.task)) {
      const ref = add(node.task_id ?? context.task, node.result_id ?? context.result);
      if (context.task && ref.task !== context.task || context.result && ref.result !== context.result) unavailable();
      if (success && ref.result) selected?.tasks.add(ref.task);
      childContext = {kind, ...ref};
      // 每个 fact 的来源也必须属于这份正式查询，不能将其他任务的数值塞入同一回执。
      if (Array.isArray(node.facts)) for (const value of node.facts) {
        const fact = object(value); if (!fact) unavailable();
        if (fact.task_id !== undefined && fact.task_id !== ref.task) unavailable();
      }
    } else if (kind === "metric_calculate" && (success || hasFacts(node) || Array.isArray(node.results))) {
      const inputs = object(node.inputs); if (!inputs || !Object.keys(inputs).length) unavailable();
      const inputTasks = new Set<string>();
      for (const value of Object.values(inputs)) {
        const input = object(value); if (!input) unavailable();
        if (input.kind === "user_constant") continue;
        const ref = add(input.task_id, input.result_id); inputTasks.add(ref.task);
        if (input.fact_id !== undefined && !text(input.fact_id).startsWith(`fact:${ref.task}:`)) unavailable();
      }
      if (!inputTasks.size) unavailable();
      if (node.sources !== undefined) {
        if (!Array.isArray(node.sources) || !node.sources.length) unavailable();
        const declared = new Set<string>();
        for (const value of node.sources as unknown[]) {
          const source = object(value); if (!source) unavailable();
          declared.add(add(source.task_id, source.result_id).task);
        }
        if ([...inputTasks].some(task => !declared.has(task))) unavailable();
      }
      childContext = {kind};
    } else if (kind === "data_availability" && success) {
      const codes = object(node.request)?.org_codes;
      if (!Array.isArray(codes) || !codes.length || !codes.every(code => typeof code === "string" && code)) unavailable();
      const scope = codes as string[];
      if (context.scope && JSON.stringify([...context.scope].sort()) !== JSON.stringify([...scope].sort())) unavailable();
      organizationScopes.push(scope); referencesSeen += 1; childContext = {kind, scope};
    } else if (hasFacts(node) || (success && (Array.isArray(node.results) || typeof node.public_answer === "string"))) {
      unavailable();
    }
    const nested = object(node.result);
    if (nested) {
      // 部分旧回执将正式数据放在 result 内；外层身份不能与内层矛盾。
      if (node.task_id !== undefined && nested.task_id !== undefined && node.task_id !== nested.task_id
        || node.result_id !== undefined && nested.result_id !== undefined && node.result_id !== nested.result_id) unavailable();
      collect(nested, {...childContext, kind, ...(typeof node.task_id === "string" ? {task: node.task_id} : {}),
        ...(typeof node.result_id === "string" ? {result: node.result_id} : {})});
    }
    if (node.payloads !== undefined) collect(node.payloads, childContext);
    // 未知包装不能隐藏事实。已识别叶子的行、计算变量等业务字段由上述专用契约处理。
    if (!queryKinds.has(kind ?? "") && !["metric_calculate", "data_availability", "semantic_results"].includes(kind ?? "")) {
      for (const [key, child] of Object.entries(node)) {
        if (["semantic_task", "result", "payloads"].includes(key)) continue;
        if (targetKeys.includes(key) && object(child)?.required_metrics !== undefined) {
          // 已绑定指标的 comparisons 是比较期声明。仅跳过按目标协议核验的声明，其他字段仍逐层复核。
          const target = readInquiryTargetSnapshot(child);
          if (!target) unavailable();
          organizationScopes.push(target.organizations.codes);
          for (const [field, member] of Object.entries(target)) if (field !== "required_metrics") collect(member);
        } else if (kind === "inquiry_query_reuse" && success && key === "source") {
          const source = object(child);
          if (source?.kind !== "analysis_evidence" || source.status !== "succeeded" ||
              !Object.keys(source).every(k => ["kind", "status", "org_codes", "inquiry_scope", "tasks"].includes(k)) ||
              source.inquiry_scope !== undefined && !isInquiryScope(source.inquiry_scope) ||
              !Array.isArray(source.tasks) || !source.tasks.every(task => object(task) &&
                ["succeeded", "failed"].includes(String(object(task)?.status)) &&
                Object.keys(object(task) ?? {}).every(k => ["task_id", "result_id", "status"].includes(k)))) unavailable();
          collect(child, {reusedSource: true}, selected);
        }
        else collect(child);
      }
    }
  };
  const collectSnapshot = (value: unknown): void => {
    const snapshot = object(value);
    if (!snapshot || snapshot.version !== 1 || snapshot.delivery_path !== "direct_query"
      || !Array.isArray(snapshot.sources) || !snapshot.sources.length) unavailable();
    for (const value of snapshot.sources as unknown[]) {
      const source = object(value); if (!source) unavailable();
      const ref = add(source.task_id, text(source.result_id));
      const expected = `query:${encodeURIComponent(ref.task)}:${encodeURIComponent(ref.result!)}`;
      if (source.result_ref !== expected) unavailable();
    }
  };
  for (const value of values) {
    const receipt = object(value);
    if (receipt?.inquiry_admission_snapshot !== undefined) {
      const admitted = readInquiryTargetSnapshot(receipt.inquiry_admission_snapshot);
      if (!admitted?.required_metrics?.length || receipt.inquiry_scope_role ||
          receipt.execution_turn_id && receipt.execution_turn_id !== admitted.operationId ||
          receipt.scope_id && receipt.scope_id !== admitted.operationId ||
          receipt.inquiry_target && object(receipt.inquiry_target)?.target_ref !== admitted.ref) unavailable();
      organizationScopes.push(admitted.organizations.codes);
    }
    const target = readInquiryTargetSnapshot(receipt?.inquiry_target_snapshot);
    if (receipt?.inquiry_target_snapshot !== undefined && !target) unavailable();
    if (target) organizationScopes.push(target.organizations.codes);
    if (target?.organizations.scope_gap_org_codes) organizationScopes.push(target.organizations.scope_gap_org_codes);
    if (receipt && target && !receipt.result_reused && !receipt.inquiry_reuse_target_ref && target.ref === `target:${target.operationId}` && ["analysis_evidence","semantic_results",
        "inquiry_query_reuse","data_availability","inquiry_query_error"].includes(String(receipt?.kind))) {
      if (receipt.execution_turn_id && receipt.execution_turn_id !== target.operationId ||
           receipt.scope_id && receipt.scope_id !== target.operationId) unavailable();
      const previous = liveTargets.get(target.ref);
      if (previous && (!equal(previous.required_metrics,target.required_metrics) ||
          !equal(previous.organizations,target.organizations) || !equal(previous.time,target.time))) unavailable();
      liveTargets.set(target.ref, target);
    }
    if (receipt?.kind === "analysis_answer" && receipt.error_code === "INQUIRY_TARGET_INCOMPLETE") {
      const bound = liveTargets.get(text(object(receipt.target_coverage)?.target_ref));
      if (!Object.keys(receipt).every(key => ["kind", "status", "error_code", "validation_stage", "retryable", "target_coverage"].includes(key)) ||
          !bound || receipt.status !== "ARGUMENT_ERROR" || receipt.validation_stage !== "prerequisite" ||
          receipt.retryable !== true || !matchesCoverage(receipt.target_coverage, bound)) unavailable();
      organizationScopes.push(bound.organizations.codes);

      continue;
    }
    if (!selections || !receipt) {collect(value); continue;}
    const selected: ReceiptSelection = {tasks: new Set<string>(), failed: false, runs: []};
    collect(receipt, {}, selected);
    selections.set(receipt, selected);
  }
  for (const task of resultTasks) if (failedTasks.has(task)) failedTasks.set(task, "unverifiable");
  return {tasks, failedTasks, evidenceTasks, requiredRows, sampleTasks, organizationScopes, questions};
}

/** 将公开问题引用定向还原为实际展示范围；问题读取不移动焦点，也不执行查询。 */
export async function resolveHistoryOrganizationScopes(sources: HistorySources, reader: HistoryQuestionReader | undefined,
  unavailable: () => never): Promise<string[][]> {
  const scopes = [...sources.organizationScopes];
  if (!sources.questions.length) return scopes;
  if (!reader) unavailable();
  for (const ref of sources.questions) {
    const view = await reader.question(ref.question_id, ref.version);
    if (!view || view.question.question_id !== ref.question_id || view.question.version !== ref.version) unavailable();
    const field = view.question.scope.field;
    if (field !== "organizations" && field !== "comparison_organizations") continue;
    const published = new Set(view.question.options.map(option => option.option_id));
    if (ref.option_ids.some(id => !published.has(id))) unavailable();
    if (!ref.selected && (ref.option_ids.length !== published.size
      || view.question.options.some(option => !ref.option_ids.includes(option.option_id)))) unavailable();
    if (ref.selected && !view.binding.receipts.some(receipt => {
      const ids = receipt.selected_options?.map(option => option.option_id) ?? [];
      return ids.length === ref.option_ids.length && ids.every(id => ref.option_ids.includes(id));
    })) unavailable();
    let codes: string[];
    if (view.binding.reason === "source_confirmation") {
      const condition = view.binding.sourceConfirmation?.organizationCondition as {codes?: unknown} | undefined;
      if (!Array.isArray(condition?.codes)) unavailable();
      codes = condition.codes.filter((code): code is string => typeof code === "string" && !!code);
      if (codes.length !== condition.codes.length) unavailable();
    } else {
      codes = ref.option_ids.map(id => view.binding.options.find(option => option.option_id === id)?.candidate.code)
        .filter((code): code is string => typeof code === "string" && !!code);
      if (codes.length !== ref.option_ids.length) unavailable();
    }
    if (!codes.length) unavailable();
    scopes.push([...new Set(codes)]);
  }
  return scopes;
}
