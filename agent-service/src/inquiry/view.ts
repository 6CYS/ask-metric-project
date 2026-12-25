import {isDeepStrictEqual} from "node:util";
import type {AgentMessage} from "@earendil-works/pi-agent-core";
import {analysisEvidenceAliases} from "../analysis/verifiedFindings.js";
import {queryResultStatus} from "../queryResultStatus.js";
import {compareDecimal} from "./topics/decimal.js";

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(record) : [];
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const text = (value: unknown): string => typeof value === "string" ? value : "";
const pick = (source: Row, names: readonly string[]): Row => Object.fromEntries(names.filter(name => source[name] !== undefined).map(name => [name, source[name]]));
const decimal = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

/** 模型只需要一次相同定义；不同口径、解释及正式绑定全部保留。 */
export function compactInquiryMetric<T extends Row>(metric: T): T {
  const compact = {...metric};
  if (typeof compact.description === "string" && compact.description === compact.explanation) delete compact.explanation;
  return compact;
}

interface EvidenceTable extends Row {
  metric_code: string; date: string; unit: string; columns: ["ref", "org", "value"]; rows: string[][]; step_ids: string[];
}
interface UnavailableMetric extends Row {
  metric_code: string; reason: string; org_codes: string[]; row_count: number;
  data_status: "present" | "missing"; data_notice: string;
  raw_rows?: Array<{ref: string; org_code: string; value: string}>;
  direction_refs?: Array<{ref: string; org_code: string}>;
}

export interface InquiryMetadataBlocker {
  metric_code: string;
  reason: "unknown_unit" | "unknown_percentage_encoding";
}

function metadataReason(atom: Row, metric: Row): InquiryMetadataBlocker["reason"] | undefined {
  if (atom.value_policy === "source_raw_v1" || metric.value_policy === "source_raw_v1") return undefined;
  const unit = text(atom.unit) || text(metric.unit), encoding = atom.value_encoding ?? metric.value_encoding;
  return !unit ? "unknown_unit" : unit === "%" && !["ratio", "percent"].includes(text(encoding))
    ? "unknown_percentage_encoding" : undefined;
}

/** 只有已取得的事实全部被元数据阻塞才可复用；缺数、格式错误和派生结果都不证明此事。 */
export function inquiryMetadataBlockers(evidence: Row): InquiryMetadataBlocker[] {
  return rows(evidence.metric_descriptors).flatMap(metric => {
    const code = text(metric.code), facts = rows(evidence.evidence_items).filter(atom => atom.type === "fact" && atom.metric_code === code);
    if (!facts.length || facts.some(atom => !decimal.test(text(atom.value)) || !metadataReason(atom, metric))) return [];
    return [...new Set(facts.map(atom => metadataReason(atom, metric)))].flatMap(reason => reason ? [{metric_code: code, reason}] : []);
  });
}

/** 覆盖与任务仅共享模型视图表头；字段集合变化时另起表，保留缺失、null和原行序。 */
function executionTables(items: Row[]): Row[] {
  const tables: Array<{columns: string[]; rows: unknown[][]}> = [];
  for (const item of items) {
    const fields: Array<[string, unknown]> = Object.entries(item).flatMap(([key, value]) =>
      key === "request" && record(value) && Object.keys(value).length
        ? Object.entries(value).map(([field, cell]): [string, unknown] => [`request.${field}`, cell])
        : [[key, value]]);
    const columns = fields.map(([key]) => key), values = fields.map(([, value]) => value);
    const previous = tables[tables.length - 1];
    if (previous && isDeepStrictEqual(previous.columns, columns)) previous.rows.push(values);
    else tables.push({columns, rows: [values]});
  }
  return JSON.stringify(tables).length < JSON.stringify(items).length ? tables : items;
}

function unavailableRecovery(reason: string, dataStatus: "present" | "missing"): string {
  if (reason === "unknown_percentage_encoding")
    return "正式指标的百分比编码未确认。重复查询同一数值不能补齐编码；若有 raw_rows，可按原值引用并说明限制，不换算成百分数。";
  if (reason === "unknown_unit")
    return "正式指标单位未维护。重复查询同一数值不能补齐单位；若有 raw_rows，可按原值引用并说明限制，不换算或跨指标比较。";
  if (reason === "unavailable_calculation_input")
    return "先核对所依赖输入的不可用原因；输入未修正时不重复计算，也不引用派生结果，保留其他可用事实。";
  return dataStatus === "missing"
    ? "说明本次机构、指标和期间未取得该项数值，保留其他可用事实；已有明确缺口不重复查同一条件，也不擅自改成其他期间。"
    : "已有源值，但格式或展示不可用，不能表述为没有数据；说明该限制并保留其他可用事实，不重复查询相同条件。";
}

/** 仅关联已执行子问的正式缺口和同一回执上签发的原子。 */
export function commonDateGapRefs(evidence: Row): Map<string, string> {
  const refs = new Map<string, string>();
  if (evidence.date_selection !== "latest_common" || evidence.row_count !== 0 ||
      (Array.isArray(evidence.inquiry_issues) && evidence.inquiry_issues.length) || evidence.has_fact_conflicts) return refs;
  const atoms = rows(evidence.evidence_items);
  for (const item of rows(evidence.requirement_dispositions)) {
    if (!text(item.id) || item.status !== "gap" || !text(item.reason) || !strings(item.step_ids).length) continue;
    const gap = atoms.find(atom => atom.type === "gap" && atom.display === item.reason);
    if (gap && text(gap.ref)) refs.set(text(item.id), text(gap.ref));
  }
  return refs;
}

type ComparableValue = {ref: string; value: string};

/** 只排列事实引用，不把展示精度相同的两个金额当作并列。 */
function descendingRefs(values: ComparableValue[]) {
  const groups: string[][] = [];
  try {
    values.sort((a, b) => compareDecimal(b.value, a.value));
    let prior: string | undefined;
    for (const {value, ref} of values) {
      const group = groups.at(-1);
      // 单成员不会触发 sort 的比较器，也须经过精确十进制解析。
      if (compareDecimal(prior ?? value, value) === 0 && group) group.push(ref);
      else groups.push([ref]);
      prior = value;
    }
  } catch {
    // 旧回执原值超出精确比较范围时保留原始事实，省略推导顺序。
    return [];
  }
  return groups;
}

/** 筛选依据也含未命中机构。只对当日已签发的完整命中组比较原值，不从展示值推算名次。 */
function matchedExtrema(
  observation: Row, facts: Row[], descriptors: ReadonlyMap<string, Row>, aliases: ReadonlyMap<string, string>,
) {
  const members = new Set(strings(observation.matched_org_codes));
  if (!members.size || members.size !== observation.count || !text(observation.date)) return;
  const ids = new Set(strings(observation.fact_refs));
  const bindings = new Set(rows(observation.criteria).map(item => text(item.metric_ref)));
  const metrics = [...descriptors.values()].filter(metric => bindings.has(text(metric.binding_ref)));
  if (!bindings.size || bindings.has("") || metrics.length !== bindings.size) return;
  const result = [];
  for (const metric of metrics) {
    const values: ComparableValue[] = [];
    const seen = new Set<string>();
    for (const fact of facts) {
      const org = text(fact.org_code);
      if (fact.metric_code !== metric.code || !members.has(org) || !ids.has(text(fact.fact_id))) continue;
      const ref = aliases.get(text(fact.ref));
      if (!ref || seen.has(org) || fact.date !== observation.date || !metric.unit || fact.unit !== metric.unit ||
          fact.metadata_version !== metric.metadata_version ||
          (fact.value_encoding ?? metric.value_encoding) !== metric.value_encoding ||
          (fact.value_policy ?? metric.value_policy) !== metric.value_policy) return;
      seen.add(org);
      values.push({ref, value: text(fact.value)});
    }
    if (seen.size !== members.size) return;
    const order = descendingRefs(values);
    if (!order.length) return;
    result.push({metric_code: metric.code, max_refs: order[0], min_refs: order.at(-1)});
  }
  return result;
}

/** 只改变模型读取形式；原子身份、权限、原始精度及审计记录仍由原回执维护。 */
export function inquiryEvidenceView(
  evidence: Row, evidenceRef: string, focus?: {org_code: string; metric_codes: string[]},
): object {
  const scope = pick(evidence, ["kind", "status", "run_ref", "scope_id", "frame_id", "execution_turn_id", "actual_dates", "analysis_date",
    "date_selection", "organization_alignment", "common_date_status", "requested_start", "requested_end", "checked_on", "row_count", "gaps", "limitations",
    "source_notice", "snapshot_notice", "defaults_applied", "plan", "unresolved_org_notice"]);
  if (record(scope.plan) && Array.isArray(scope.plan.steps)) {
    const plan = scope.plan;
    scope.plan = {...plan, steps: rows(plan.steps).map(step => {
      const {rationale, ...rest} = step;
      return rationale === plan.objective ? rest : step;
    })};
  }
  if (evidence.status !== "succeeded") return {...scope, ...pick(evidence, ["error_code", "retryable"])};
  const atoms = rows(evidence.evidence_items);
  // 必须从完整集合建立别名；不可用值仍占原编号，后面的可用事实不能前移。
  const aliases = new Map([...analysisEvidenceAliases(evidenceRef, atoms.map(atom => ({ref: text(atom.ref), type: text(atom.type),
    judgment_kind: text(atom.judgment_kind), topic_alias: text(atom.topic_alias)})))].map(([alias, ref]) => [ref, alias]));
  const descriptors = new Map(rows(evidence.metric_descriptors).map(metric => [text(metric.code), metric]));
  const byFact = new Map(atoms.filter(atom => typeof atom.fact_id === "string").map(atom => [text(atom.fact_id), text(atom.ref)]));
  const inputs = (atom: Row) => [...new Set([...strings(atom.input_refs), ...strings(atom.input_fact_refs)].map(ref => byFact.get(ref) ?? ref))];
  const unavailable = new Map<string, string>();
  const metadata = (atom: Row) => {
    const metric = descriptors.get(text(atom.metric_code)) ?? {};
    return {metric, unit: text(atom.unit) || text(metric.unit), encoding: atom.value_encoding ?? metric.value_encoding};
  };
  const numericAtoms = atoms.filter(atom => ["fact", "calculation"].includes(text(atom.type)));
  for (const atom of numericAtoms) {
    const {metric} = metadata(atom);
    const reason = metadataReason(atom, metric)
      ?? (!decimal.test(text(atom.value)) || !text(atom.display) ? "missing_value" : undefined);
    if (reason) unavailable.set(text(atom.ref), reason);
  }
  // 已知不可用输入不能通过派生计算重新变成可引用数值。
  for (let changed = true; changed;) {
    changed = false;
    for (const atom of numericAtoms) if (atom.type === "calculation" && !unavailable.has(text(atom.ref))
      && inputs(atom).some(ref => unavailable.has(ref))) {
      unavailable.set(text(atom.ref), "unavailable_calculation_input"); changed = true;
    }
  }
  const organizations: Record<string, string> = {};
  const codes = strings(evidence.org_codes), names = strings(evidence.org_names);
  codes.forEach((code, index) => {if (names[index]) organizations[code] = names[index];});
  const tables = new Map<string, EvidenceTable>(), missing = new Map<string, UnavailableMetric>();
  const calculations: Row[] = [];
  const unknownRawScale = new Set<string>(), directionOnly = new Set<string>();
  const changes = new Map<string, ComparableValue[]>();
  const changeNames = new Map<string, string>();
  for (const atom of numericAtoms) {
    const {metric, unit, encoding} = metadata(atom), org = text(atom.org_code), ref = text(atom.ref);
    if (org && text(atom.org_name)) organizations[org] = text(atom.org_name);
    const metricCode = text(atom.metric_code) || text(atom.calculation_id) || "calculation";
    const date = text(atom.date), hint = record(metric.analysis_hint) ? metric.analysis_hint : {};
    const basis = atom.comparison ?? hint.comparison ?? metric.value_basis;
    const role = atom.comparison_role ?? hint.comparison_role;
    // 比较身份由执行元数据或正式口径确定；目录名称本身不能签发方向引用。
    const period = text(atom.comparison) || text(hint.comparison);
    const formalChange = period
      ? ["mom", "yoy", "ytd"].includes(period) && ["difference", "rate"].includes(text(role))
      : ["较上月", "较同期", "较年初"].includes(text(metric.value_basis));
    const reason = unavailable.get(ref);
    const raw = (atom.value_policy ?? metric.value_policy) === "source_raw_v1";
    // 已登记的比较口径可展示幅度，不扩展可推导方向的判断范围。
    const catalogBasis = text(metric.value_basis);
    const catalogPeriod = catalogBasis.replace(/(?:增幅|增量)$/u, "");
    const catalogRole = catalogBasis.endsWith("增幅")
      || catalogBasis === catalogPeriod && text(metric.name).endsWith("增幅") ? "rate" : "difference";
    const catalogMagnitude = !period && !raw && (!role || role === catalogRole)
      && ["较上月", "较同期", "较年初", "较上季"].includes(catalogPeriod)
      && ["元", "万元", "亿元", "%", "％"].includes(unit);
    const unknownScale = raw && !["ratio", "percent"].includes(text(metric.source_value_encoding))
      && !metric.source_amount_base_code;
    if (unknownScale) unknownRawScale.add(ref);
    // 正式差额的符号与百分比倍率无关；当期原值、增幅及缺失值不能证明同一方向。
    const difference = formalChange && (period ? role === "difference" : !text(metric.name).endsWith("增幅"));
    if (atom.type === "fact" && difference && decimal.test(text(atom.value)) && text(atom.display)
      && (unknownScale || reason === "unknown_percentage_encoding")) directionOnly.add(ref);
    const usage = directionOnly.has(ref) ? "direction_only"
      : (formalChange || catalogMagnitude) && !unknownScale && !reason ? "magnitude" : "value_only";
    const unconfirmedCatalogValue = !formalChange && metric.value_policy === "source_raw_v1" &&
      metric.semantic_status === "catalog_only" && !metric.source_value_encoding && !metric.source_amount_base_code &&
      !metric.analysis_hint && !metric.value_basis && !unit;
    const undocumentedPeriod = atom.type === "fact" && metric.value_basis === "当日数"
      && metric.semantic_status === "catalog_only" && !metric.quantity_kind
      && !text(metric.description).trim() && !text(metric.explanation).trim();
    const header = {metric_code: metricCode, metric_name: text(atom.metric_name) || text(metric.name), date, unit,
      ...((atom.value_policy ?? metric.value_policy) === "source_raw_v1" && !metric.source_value_encoding
        ? {source_unit_notice: "历史原值缺少已核验的源单位，不可自行换算。"} : {}),
      ...(undocumentedPeriod ? {measurement_period: "unconfirmed"} : {}),
      ...pick(compactInquiryMetric(metric), ["source_metric_code", "base_name", "description", "explanation", "quantity_kind", "frequency",
        "semantic_source", "semantic_status", "limitations", "source_value_encoding"]),
      ...(atom.value_policy ?? metric.value_policy ? {value_policy: atom.value_policy ?? metric.value_policy} : {}),
      ...(basis !== undefined ? {basis} : {}), ...(role !== undefined ? {comparison_role: role} : {}),
      ...(atom.type === "fact" ? {reference_usage: usage} : {}),
      ...(usage === "direction_only" ? {interpretation: "用 |direction 展示已核实的差额方向；单位或编码待确认，不能换算变动幅度。"}
        : unknownScale && !unconfirmedCatalogValue ? {interpretation: "只可引用源值，不据此推断指标升降或换算幅度。"} : {}),
      ...(unconfirmedCatalogValue ? {interpretation: "正式比较身份与业务定义尚未确认；可展示该项数值，不能仅凭目录名称判断升降或风险水平。历史原值缺少正式单位，不可自行换算。"} : {}),
      ...(encoding !== undefined ? {value_encoding: encoding} : {})};
    const key = JSON.stringify([metricCode, date, unit, basis, role, usage]);
    if (reason) {
      // 数值是否存在与能否引用分开表达；元数据未确认不能被压缩成“没有数据”。
      const dataStatus = atom.value === null || atom.value === undefined || atom.value === "" ? "missing" : "present";
      const id = `${key}:${reason}:${dataStatus}`, group: UnavailableMetric = missing.get(id) ?? {...header, reason,
        data_status: dataStatus, data_notice: dataStatus === "present"
          ? "本次已取得数值；当前不可用原因属于展示或计算限制，不代表没有数据。"
          : "本次未取得该项数值。", org_codes: [], row_count: 0};
      if (directionOnly.has(ref)) (group.direction_refs ??= []).push({ref: aliases.get(ref) ?? ref, org_code: org});
      if (atom.type === "fact" && text(metric.binding_ref) && decimal.test(text(atom.value))
        && (reason === "unknown_unit" || reason === "unknown_percentage_encoding")) {
        (group.raw_rows ??= []).push({ref: aliases.get(ref) ?? ref, org_code: org, value: text(atom.value)});
      }
      if (org && !group.org_codes.includes(org)) group.org_codes.push(org);
      group.row_count++; missing.set(id, group); continue;
    }
    // 仅比较单机构同日、同基期和同单位的正式差额。排序本身不代表构成或因果。
    const alias = aliases.get(ref);
    if (codes.length === 1 && org && org === codes[0] && date && alias && !evidence.has_fact_conflicts &&
        atom.type === "fact" && difference && !raw && usage === "magnitude" &&
        unit === metric.unit && ["元", "万元", "亿元"].includes(unit) &&
        atom.metadata_version === metric.metadata_version) {
      const groupKey = JSON.stringify([date, basis, unit, metric.measurement_period]);
      const group = changes.get(groupKey) ?? [];
      group.push({ref: alias, value: text(atom.value).replace(/^[+-]/u, "")});
      changes.set(groupKey, group);
      changeNames.set(alias, header.metric_name);
    }
    const table = tables.get(key) ?? {...header, columns: ["ref", "org", "value"], rows: [], step_ids: []} as EvidenceTable;
    table.rows.push([aliases.get(ref) ?? ref, org, text(atom.display)]);
    table.step_ids = [...new Set([...table.step_ids, ...strings(atom.step_ids)])]; tables.set(key, table);
    if (atom.type === "calculation") calculations.push({ref: aliases.get(ref) ?? ref,
      ...pick(atom, ["calculation", "formula", "method"]), input_refs: inputs(atom).map(input => aliases.get(input) ?? input)});
  }
  const byRef = new Map(atoms.map(atom => [text(atom.ref), atom])), rankingOrder = new Map<string, number>();
  const filters = new Map(rows(evidence.observations).filter(o => o.type === "filter").map(o => [text(o.ref), o]));
  const findings = atoms.filter(atom => {
    const kind = text(atom.judgment_kind);
    const direction = kind === "comparison_direction" || kind === "baseline_divergence";
    return kind && inputs(atom).every(ref => direction && directionOnly.has(ref)
      || !unavailable.has(ref) && !(direction && unknownRawScale.has(ref)));
  })
    .map(atom => {
      const refs = inputs(atom);
      const filter = atom.judgment_kind === "filter" && filters.get(text(atom.ref));
      const extrema = filter && filter.date === atom.date && !evidence.inquiry_summary_only && !evidence.has_fact_conflicts
        ? matchedExtrema(filter, refs.flatMap(ref => {
          const fact = byRef.get(ref);
          return fact?.type === "fact" && !unknownRawScale.has(ref) ? [fact] : [];
        }), descriptors, aliases) : undefined;
      const ranked = atom.judgment_kind === "ranking" ? refs.map(ref => byRef.get(ref)).filter(item => item?.type === "fact"
        && item.org_code === atom.org_code && item.date === atom.date) : [];
      const subject = ranked.length === 1 ? ranked[0] : undefined;
      // 全体比较依据保存在原回执；模型只需本条排名对应的事实和后端已算好的名次。
      if (subject) {
        const ref = aliases.get(text(subject.ref)) ?? text(subject.ref);
        if (!rankingOrder.has(ref)) rankingOrder.set(ref, rankingOrder.size);
      }
      return {ref: aliases.get(text(atom.ref)) ?? text(atom.ref),
        ...(extrema ? {matched_extrema: extrema} : {}),
        ...pick(atom, ["judgment_kind", "display", "rank", "position", "org_code", "date", "step_ids",
          "higher_count", "lower_count", "equal_count", "median", "difference_from_median", "mean", "difference_from_mean",
          "mean_excluding_self", "difference_from_mean_excluding_self"]),
        ...(subject ? {metric_code: subject.metric_code} : pick(atom, ["metric_code"])),
        input_refs: (subject ? [text(subject.ref)] : refs).map(ref => aliases.get(ref) ?? ref)};
    });
  for (const table of tables.values()) table.rows.sort((left, right) =>
    (rankingOrder.get(left[0] ?? "") ?? Number.MAX_SAFE_INTEGER) - (rankingOrder.get(right[0] ?? "") ?? Number.MAX_SAFE_INTEGER));
  // 执行完成只属于这次查询，不能将局部取数成功表述为整道业务问题已得到证明。
  const queryExecution = {scope: "current_batch", ...queryResultStatus(evidence),
    ...pick(evidence, ["requirement_dispositions"])} as Row;
  if (evidence.execution_mode === "inquiry" && Array.isArray(evidence.requirement_dispositions)) {
    queryExecution.requirement_dispositions = rows(evidence.requirement_dispositions).map(item =>
      item.status === "completed" ? {...pick(item, ["id", "step_ids"]), status: "steps_completed"} : item);
  }
  if (Array.isArray(evidence.coverage_checks)) queryExecution.coverage_checks = executionTables(rows(evidence.coverage_checks).map(check => ({
    ...pick(check, ["scope", "date_count", "earliest", "latest", "dates", "has_more", "gaps", "request"]),
    ...(record(check.request) ? {request: pick(check.request, ["dimension", "metric_codes", "org_codes", "start", "end", "match", "page", "page_size"])} : {}),
  })));
  if (Array.isArray(evidence.tasks)) queryExecution.tasks = executionTables(rows(evidence.tasks).map(task => ({
    ...pick(task, ["task_id", "status", "truncated", "error_code", "request"]),
    ...(record(task.data_availability) ? {data_status:task.data_availability.status,
      ...pick(task.data_availability,["row_count","value_count","null_value_count"])} : {}),
    ...(record(task.request) ? {request: pick(task.request, ["metric_codes", "org_codes", "time", "selection", "operation"])} : {}),
  })));
  const verified = record(evidence.verified_findings) ? evidence.verified_findings : {};
  let boundary = text(verified.boundary);
  const order = [...changes.values()].filter(group => group.length > 1).map(descendingRefs)
    .filter(group => group.length).map(group => group.map(ties =>
      ties.map(ref => ({ref, metric_name: changeNames.get(ref)}))));
  if (order.length)
    boundary += "absolute_change_order按同组变动金额绝对值从大到小排列，同列并列。仅比较量级，不代表贡献排名。解释时只比较同层分项，扣项减少形成支持。正式增量足以解释方向，无须重算总额或声称相等。";
  if (codes.length > 1 && evidence.execution_mode === "inquiry")
    boundary += "结果只含本次授权范围。不能声称已计入无权机构，缺报不补零、不排名。只问合计时不列名单。";
  if (rankingOrder.size)
    boundary += "排名统计直接用findings对应行的ref（如{{e1.j1|mean}}），不能用金额引用或按展示行重算。差额为本行减参照，负值表示低于，正值表示高于，直接用带符号的差额，无需direction。";
  const followupCodes = new Set(rows(evidence.followup_metrics).map(metric => text(metric.code)));
  // 后续指标是目录入口而非已查询数值；仅发送本回执注册过的短引用描述。
  const followupMetrics = rows(evidence.candidate_map).filter(metric => followupCodes.has(text(metric.code))).map(compactInquiryMetric);
  const recovery = [...new Set([...missing.values()].map(metric => unavailableRecovery(metric.reason, metric.data_status)))];
  const projection = {organizations, tables: [...tables.values()], unavailable_metrics: [...missing.values()], findings, calculations};
  // 先用完整证据签发别名，再按已核验的排名行缩小展示。统计范围仍是原榜参评集合。
  if (focus && rankingOrder.size) {
    const selected = findings.filter((f: Row) => f.judgment_kind === "ranking" &&
      f.org_code === focus.org_code && focus.metric_codes.includes(text(f.metric_code)));
    if (selected.length) {
      const refs = new Set(selected.flatMap(f => f.input_refs));
      projection.findings = selected;
      const name = organizations[focus.org_code];
      projection.organizations = name ? {[focus.org_code]: name} : {};
      projection.tables = projection.tables.flatMap(table => {
        const rows = table.rows.filter(row => row[0] && refs.has(row[0]));
        return rows.length ? [{...table, rows}] : [];
      });
      projection.calculations = [];
      projection.unavailable_metrics = projection.unavailable_metrics.filter(item => focus.metric_codes.includes(item.metric_code));
      recovery.push("只展示所选机构已签发的排名行。统计按原榜同日有数机构计算，未展示不代表缺数。");
    } else {
      recovery.push("原榜未找到对应机构和指标的排名行，已返回原有明细，不根据局部结果推算名次。");
    }
  }
  const filterRef = projection.findings.find((item: Row) => item.judgment_kind === "filter")?.ref;
  if (filterRef) {
    boundary += `直接引用对应筛选判断（如{{${filterRef}}}）已包含完整范围、条件、家数和名单（仅汇总时不列名）。不在正文另写覆盖、缺报、命中或其余家数。`;
    if (projection.findings.some(item => item.matched_extrema))
      boundary += "matched_extrema比较命中组内筛选指标的同日原值，多个引用表示并列。其他指标需另按命中组核实。";
  }
  if ([...tables.values()].some(table => table.measurement_period === "unconfirmed"))
    recovery.push("measurement_period=unconfirmed 表示只核实了报表日和指标值，是否为期间累计尚未确认。普通查值可直接回答；报表所属季度可按日期确定。回答期间发生额须有覆盖该期间的正式指标，或用起算口径一致的累计值减去该期间开始前的期末基数。缺少依据时说明所问期间的金额无法确定。");
  if (evidence.common_date_status === "missing" || evidence.common_date_status === "unverified")
    recovery.push("当前没有已核实的整组共同日，各自最新值仅按实际统计日参考。根据 common_date_status 区分没有共同日和未核实，把影响和必要建议写入正文。");
  if (evidence.organization_alignment === "per_metric" && !atoms.some(atom => atom.judgment_kind === "organization_comparison" && !inputs(atom).some(ref => unavailable.has(ref))))
    recovery.push("当前结果没有已确认的跨机构同指标同日比较组。根据已有值分机构说明，保留各自日期。");
  if (evidence.row_count === 0 && numericAtoms.length === 0 && (queryExecution.status === "completed" || commonDateGapRefs(evidence).size)) {
    const commonGaps = commonDateGapRefs(evidence);
    if (commonGaps.size) {
      queryExecution.requirement_dispositions = rows(evidence.requirement_dispositions).map(item => {
        const ref = commonGaps.get(text(item.id));
        return ref ? {...item, gap_ref: aliases.get(ref) ?? ref} : item;
      });
      recovery.push("本次查询已核实所查范围没有共同统计日。用 analysis_answer 引用对应 gap_ref 说明无法给出同日数值；其他独立问题仍可继续查。");
    } else {
      recovery.push("查询已执行，本次已查范围没有数值。据实说明缺口，不重试、不更换用户指定的期间。限定只看该期间时不探查或列举其他日期。补数要求和假设核实方法可直接说明，未查的必要目标仍可继续取数。");
    }
  }
  const availability = record(evidence.data_availability) ? evidence.data_availability : undefined;
  if (queryExecution.status === "completed" && (availability?.status === "partial" ||
    evidence.result_completeness === "partial" && numericAtoms.length > 0) && !evidence.common_date_status)
    recovery.push("已查范围内部分有数。用现有结果回答并说明缺口，不为正常缺数改期或重复探查；用户另问日期覆盖或还有未查目标时才补查。");
  const missingScopes = rows(availability?.queries).flatMap(query=>rows(query.missing));
  // 回读或聚焦可能只保留部分事实，不把原集合的家数和名单带入局部视图。
  const summaries = rows(verified.direction_groups);
  const visible = new Set(summaries.length ? projection.tables.flatMap(table => table.rows.map(row => row[0])) : []);
  const metricName = (code: string) => text(descriptors.get(code)?.name) || code;
  const directionGroups = summaries.flatMap(summary => {
    const refs = strings(summary.input_refs).map(ref => aliases.get(ref));
    if (!refs.length || !refs.every(ref => ref && visible.has(ref)) || !record(summary.counts)) return [];
    // 模型直接看到同组机构与正式指标名，数值仍按原表引用，保留后端签发的家数。
    return [{date: summary.date, period: summary.period,
      ...(Array.isArray(summary.covered_org_codes) ? {
        covered_count: summary.covered_org_codes.length, missing_count: strings(summary.missing_org_codes).length,
      } : {}),
      metrics: Object.entries(summary.counts).map(([code, counts]) => ({code, name: metricName(code), counts})),
      groups: rows(summary.groups).map(group => ({
        directions: Object.entries(record(group.directions) ? group.directions : {}).map(([code, value]) => [code, metricName(code), value]),
        count: group.count, organizations: strings(group.org_codes).map(code => [code, organizations[code]]),
      })),
    }];
  });
  // 原始缺数范围仍在回执；模型仅接收有界摘要，避免缺数名单挤占上下文。
  return {...scope, ...(availability ? {data_availability:{status:availability.status,
      missing_scope:missingScopes.slice(0,12),missing_scope_truncated:missingScopes.length>12 || rows(availability.queries).some(q=>q.missing_scope_truncated===true)}} : {}),
    // 后端完成的是实际提交的机构子集，历史回执也要按用户要求的范围标记缺口。
    result_completeness:evidence.unresolved_org_notice ? "partial" :
      evidence.result_completeness ?? (evidence.complete === true ? "complete" : evidence.complete === false ? "partial" : "unknown"),
    query_execution: queryExecution, ...(boundary ? {finding_boundary: boundary} : {}),
    ...(recovery.length ? {recovery} : {}),
    evidence_ref: evidenceRef, ...projection,
    ...(order.length ? {absolute_change_order: order} : {}),
    ...(directionGroups.length ? {direction_groups: directionGroups} : {}),
    ...(followupMetrics.length ? {followup_metrics: followupMetrics} : {})};
}

/** 同一正式身份只发送一次定义；分页、匹配关系和未确认建议仍属于各自检索结果。 */
export function inquiryCatalogView(value: unknown): unknown {
  if (!record(value)) return value;
  const results = Array.isArray(value.results) ? value.results : Array.isArray(value.items) ? [value] : undefined;
  if (!results) return value;
  const items = new Map<string, Row>(), bindings = new Map<string, string>(), output: Row[] = [];
  for (const result of results) {
    if (!record(result) || !Array.isArray(result.items)) return value;
    const matches: Row[] = [], suggestions = rows(result.semantic_suggestions).map(({binding_ref: _binding, ...item}) => item);
    for (const item of result.items) {
      if (!record(item)) return value;
      if (item.match_type === "semantic") {const {binding_ref: _binding, ...suggestion} = item; suggestions.push(suggestion); continue;}
      const {match_type, ...descriptor} = item, code = text(item.code), binding = text(item.binding_ref);
      if (!code || !binding || items.has(code) && !isDeepStrictEqual(items.get(code), descriptor)
        || bindings.has(binding) && bindings.get(binding) !== code) return value;
      items.set(code, descriptor); bindings.set(binding, code);
      matches.push({binding_ref: binding, ...(match_type !== undefined ? {match_type} : {})});
    }
    const {items: _items, semantic_suggestions: _suggestions, binding_map: _bindings, candidate_map: _candidates, ...metadata} = result;
    output.push({...metadata, matches, ...(suggestions.length || result.semantic_suggestions !== undefined ? {semantic_suggestions: suggestions} : {})});
  }
  const {results: _results, items: _items, binding_map: _bindings, candidate_map: _candidates, catalog_answer: _answer,
    ...metadata} = Array.isArray(value.results) ? value : {};
  return {...metadata, items: [...items.values()].map(compactInquiryMetric), results: output};
}

function projectEvidence(value: unknown, full: unknown): unknown {
  if (!record(value)) return value;
  if (value.protocol_version === 2 && record(value.state)) {
    const raw = record(full) && record(full.state) ? full.state.evidence : undefined;
    return {...value, state: {...value.state, evidence: projectEvidence(value.state.evidence, raw)}};
  }
  if (value.kind === "semantic_results" && Array.isArray(value.results)) {
    const sources = record(full) ? rows(full.results) : [];
    return {...value, results: value.results.map(item => projectEvidence(item,
      record(item) ? sources.find(source => source.run_ref === item.run_ref) : undefined))};
  }
  if (value.kind !== "analysis_evidence" || value.status !== "succeeded" || Array.isArray(value.tables)) return value;
  const body = rows(value.payloads).find(payload => payload.kind === value.kind && typeof payload.evidence_ref === "string");
  const ref = text(value.evidence_ref) || text(body?.evidence_ref);
  if (!/^e[1-9]\d*$/u.test(ref)) return value;
  const source = record(full) && full.kind === value.kind && full.run_ref === value.run_ref ? full : value;
  // 老历史可能只保存已过滤的短引用正文；没有完整原子集合时不能重新签发编号。
  if (rows(source.evidence_items).some(atom => /^e[1-9]\d*\.[vj][1-9]\d*$/u.test(text(atom.ref)))) return value;
  return inquiryEvidenceView(source, ref);
}

type ToolSchemas = readonly {name: string; parameters: unknown}[];

/** SDK 的顶层多余属性错误不带字段名，只用已声明的字段路径说明错位，不回显参数值。 */
function misplacedPaths(args: Row, schema: unknown): string[] {
  if (!record(schema) || schema.additionalProperties !== false || !record(schema.properties)) return [];
  const properties = schema.properties;
  return Object.entries(properties).flatMap(([name, child]) => {
    if (!record(child) || !record(child.properties)) return [];
    return Object.keys(child.properties).filter(key => Object.hasOwn(args, key) && !Object.hasOwn(properties, key))
      .map(key => `${name}.${key}`);
  });
}

/** 仅压缩 SDK 明确未执行的参数错误，保留字段约束；原会话仍保存完整参数用于诊断。 */
function validationFailures(messages: readonly AgentMessage[], tools: ToolSchemas) {
  const calls = new Map<string, {name: string; arguments: Record<string, unknown>}>();
  const failures = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const block of message.content) if (block.type === "toolCall") calls.set(block.id, block);
      continue;
    }
    if (message.role !== "toolResult" || !message.isError || message.details != null
      || message.content.length !== 1 || message.content[0]?.type !== "text") continue;
    const call = calls.get(message.toolCallId), body = message.content[0].text;
    if (!call || call.name !== message.toolName || !body.startsWith(`Validation failed for tool "${call.name}":\n`)) continue;
    // 与当前锁定的 SDK 回显格式及参数严格对应，不把业务错误或任意文本当作 schema 失败。
    const echo = `\n\nReceived arguments:\n${JSON.stringify(call.arguments, null, 2)}`;
    if (!body.endsWith(echo)) continue;
    const error = body.slice(0, -echo.length);
    const paths = error.includes("\n  - root: must not have additional properties")
      ? misplacedPaths(call.arguments, tools.find(tool => tool.name === call.name)?.parameters) : [];
    const change = record(call.arguments.target_change) ? call.arguments.target_change : undefined;
    if (change && record(change.time) && Object.hasOwn(change.time, "selection") &&
        error.includes("target_change.time: must not have additional properties")) paths.push("target_change.selection（与time同级）");
    const hint = paths.length ? ` 错放字段请核对路径：${paths.join("、")}。` : "";
    // SDK 在取数前拒绝的期间结构没有业务回执。把出错路径和修正动作交还模型，
    // 不能从不完整的参数推断期间、改写截止日或回显整份失败请求。
    if (["metric_query", "metric_availability"].includes(call.name) && change &&
        record(change.time) && error.includes("\n  - target_change.time:")) {
      failures.set(message.toolCallId, JSON.stringify({
        code: "INVALID_TOOL_ARGUMENTS", action: "revise_arguments", executed: false,
        issues: [{field: "target_change.time", message: error}],
        instruction: "保留本轮机构、指标和方法。指定期间请用time.expression只摘录完整时间短语，含原有截止日，不抄整句。"
          + "请勿并列提交months和end。日历换算放在time.calendar内，不能填入晚于业务日的推算日期。"
          + "已明确的自然期间可只交expression由服务端解析，不调整原范围。" + hint,
      }));
      continue;
    }
    failures.set(message.toolCallId, `${error}\n该调用未执行，失败参数已从发送副本移除。请按原问题及工具定义修正参数。${hint}`);
  }
  return failures;
}

/** 只合并发送副本末尾连续的单次集合调用，避免长串同形调用诱导模型继续重复筛选。
 * 保留最后一对真实调用和回执。中间夹有其他取证、纠正、失败或并行调用时不跨越。 */
function compactCohortTrail(messages: AgentMessage[]): AgentMessage[] {
  const last = messages.at(-1);
  if (last?.role !== "toolResult" || last.toolName !== "analysis_cohort" || !record(last.details) ||
      typeof last.details.execution_turn_id !== "string") return messages;
  const results: Row[] = [];
  let start = messages.length;
  while (start >= 2) {
    const request = messages[start - 2], response = messages[start - 1];
    if (request?.role !== "assistant" || request.content.length !== 1 || request.stopReason !== "toolUse" ||
        response?.role !== "toolResult" || response.toolName !== last.toolName || response.isError ||
        !record(response.details) || response.details.execution_turn_id !== last.details.execution_turn_id ||
        response.details.status !== "succeeded" || response.content.length !== 1) break;
    const call = request.content[0], block = response.content[0];
    if (call?.type !== "toolCall" || call.name !== last.toolName || call.id !== response.toolCallId ||
        block?.type !== "text") break;
    let view: unknown;
    try { view = JSON.parse(block.text); } catch { break; }
    if (!record(view) || !["analysis_cohort", "cohort_reuse"].includes(text(view.kind))) break;
    // 只取模型已经可见的数据。口径和统计由原回执给出，不从内部计划补名单或数值。
    const result = {...view};
    delete result.notice;
    // 同名指标可能分次按不同编码筛选。保留公开调用参数以便分辨口径、重现分页。
    results.unshift({...result, request: pick(call.arguments, [
      "sources", "parents", "day", "metrics", "ratios", "criteria", "min_pass",
      "order_by", "direction", "group_by", "limit", "offset",
    ])});
    start -= 2;
  }
  if (results.length < 2) return messages;
  const content = JSON.stringify({
    results,
    notice: "以上为连续分析的请求和结果。复用项沿用原编号，分页只影响明细展示。",
  });
  return [...messages.slice(0, start), messages.at(-2)!, {...last, content: [{type: "text", text: content}]}];
}

/** 历史只沿用每条回执签发时的别名，不以本轮证据顺序重新编号。宿主先筛选可访问历史。 */
export function projectInquiryMessages(messages: readonly AgentMessage[], tools: ToolSchemas = []): AgentMessage[] {
  const failures = validationFailures(messages, tools);
  return compactCohortTrail(messages.map<AgentMessage>(message => {
    if (message.role === "assistant" && message.content.some(block => block.type === "toolCall" && failures.has(block.id)))
      return {...message, content: message.content.map(block => block.type === "toolCall" && failures.has(block.id)
        ? {...block, arguments: {}} : block)};
    const failure = message.role === "toolResult" ? failures.get(message.toolCallId) : undefined;
    if (failure !== undefined) return {...message, content: [{type: "text", text: failure}]};
    if (message.role !== "toolResult" || message.isError || message.content.length !== 1 || message.content[0]?.type !== "text") return message;
    let value: unknown;
    try {value = JSON.parse(message.content[0].text);} catch {return message;}
    const view = message.toolName === "analysis_catalog" ? inquiryCatalogView(value) : projectEvidence(value, message.details);
    // 仅汇总偏好可能在查询视图生成后才随回执登记，不向模型额外提示个体极值。
    const summaryOnly = record(message.details) && message.details.inquiry_summary_only === true;
    const projected = summaryOnly ? JSON.stringify(view, (key, item: unknown) =>
      key === "matched_extrema" ? undefined : item) : JSON.stringify(view);
    return projected === message.content[0].text ? message : {...message, content: [{type: "text", text: projected}]};
  }));
}
