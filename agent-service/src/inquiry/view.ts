import {isDeepStrictEqual} from "node:util";
import type {AgentMessage} from "@earendil-works/pi-agent-core";
import {analysisEvidenceAliases} from "../analysis/verifiedFindings.js";
import {activeRoundExecution} from "../roundExecution.js";
import {queryResultStatus} from "../queryResultStatus.js";
import {formalComparison, publishedBasis} from "./comparisonIdentity.js";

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

/** 单条正式查询的全部要求均由缺口闭合，不能用空行、部分回执或执行失败推断。 */
export function verifiedCommonDateGaps(evidence: Row): Set<string> | undefined {
  const refs = commonDateGapRefs(evidence);
  const gaps = new Set(refs.values());
  const required = record(evidence.plan) ? rows(evidence.plan.requirements) : [];
  if (gaps.size && refs.size === rows(evidence.requirement_dispositions).length &&
      required.length && required.every(item => refs.has(text(item.id))) &&
      rows(evidence.evidence_items).every(atom => atom.type === "gap" && gaps.has(text(atom.ref))))
    return gaps;
  return undefined;
}

/** 只改变模型读取形式；原子身份、权限、原始精度及审计记录仍由原回执维护。 */
export function inquiryEvidenceView(evidence: Row, evidenceRef: string, drillParents?: ReadonlySet<string>): object {
  const scope = pick(evidence, ["kind", "status", "run_ref", "scope_id", "frame_id", "execution_turn_id", "actual_dates", "analysis_date",
    "date_selection", "trend_windows", "organization_alignment", "common_date_status", "requested_start", "requested_end", "checked_on", "row_count", "gaps", "limitations",
    "source_notice", "snapshot_notice", "defaults_applied", "plan"]);
  if (record(scope.plan) && Array.isArray(scope.plan.steps)) {
    const plan = scope.plan;
    const codes = new Map(rows(evidence.metric_descriptors).map(item => [text(item.binding_ref), text(item.code)]));
    const bindings = new Map(Object.entries(record(evidence.binding_map) ? evidence.binding_map : {})
      .filter(([alias]) => /^k\d+$/.test(alias)).map(([alias, signed]) => [signed, alias]));
    const reference = (ref: string) => bindings.get(ref) ?? codes.get(ref);
    scope.plan = {...plan, steps: rows(plan.steps).map(step => {
      const {rationale, ...rest} = step;
      // 服务端计划为每个步骤序列化了默认排名参数，普通筛选没有签发这些名次。
      const visible = rationale === plan.objective ? rest : {...step};
      // 原计划保留在原生回执，模型只需要本轮短引用或正式编码。
      if (Array.isArray(step.metric_refs))
        visible.metric_refs = strings(step.metric_refs).flatMap(ref => reference(ref) || []);
      if (Array.isArray(step.criteria))
        visible.criteria = rows(step.criteria).map(item => ({...item, metric_ref: reference(text(item.metric_ref))}));
      if (step.method === "filter") {
        delete visible.top_n;
        delete visible.position;
      }
      return visible;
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
  const sourceValues: Record<string, string> = {};
  const unknownRawScale = new Set<string>(), directionOnly = new Set<string>();
  for (const atom of numericAtoms) {
    const {metric, unit, encoding} = metadata(atom), org = text(atom.org_code), ref = text(atom.ref);
    if (org && text(atom.org_name)) organizations[org] = text(atom.org_name);
    const metricCode = text(atom.metric_code) || text(atom.calculation_id) || "calculation";
    const date = text(atom.date), hint = record(metric.analysis_hint) ? metric.analysis_hint : {};
    const basis = atom.comparison ?? hint.comparison ?? metric.value_basis;
    const declared = publishedBasis(metric.value_basis);
    const link = formalComparison({...metric, code: metricCode});
    const role = atom.comparison_role ?? hint.comparison_role ?? link?.role;
    // 执行、目录、回读必须指向相同的角色和期间。旧的单项差额仍可按正式口径展示方向。
    const period = text(atom.comparison) || text(hint.comparison) || link?.period;
    const compatible = !declared || ((!role || declared.role === role) &&
      (!period || period === declared.period) && (!metric.comparison_period || metric.comparison_period === declared.period));
    const formalChange = compatible && (period
      ? ["mom", "yoy", "ytd"].includes(period) && ["difference", "rate"].includes(text(role))
      : declared?.role === "difference");
    const reason = unavailable.get(ref);
    const raw = (atom.value_policy ?? metric.value_policy) === "source_raw_v1";
    const unknownScale = raw && !["ratio", "percent"].includes(text(metric.source_value_encoding))
      && !metric.source_amount_base_code;
    if (unknownScale) unknownRawScale.add(ref);
    // 旧源值仅标注了基期时，须有源指标关联或已签发的角色，不能从名称猜测方向。
    const linkedSource = text(metric.source_metric_code);
    const difference = formalChange && (role ?? declared?.role) === "difference"
      && (!unknownScale || role === "difference" || !!linkedSource && linkedSource !== metricCode);
    if (atom.type === "fact" && difference && decimal.test(text(atom.value)) && text(atom.display)
      && (unknownScale || reason === "unknown_percentage_encoding")) directionOnly.add(ref);
    const usage = directionOnly.has(ref) ? "direction_only" : formalChange && !unknownScale && !reason ? "change_or_value" : "value_only";
    const unconfirmedCatalogValue = !formalChange && metric.value_policy === "source_raw_v1" &&
      metric.semantic_status === "catalog_only" && !metric.source_value_encoding && !metric.source_amount_base_code &&
      !metric.analysis_hint && !metric.value_basis && !unit;
    // 目录描述可能只给出公式。日期本身只定位观测，定义中另有明确期间时仍按定义使用。
    const observationDateOnly = atom.type === "fact" && basis === "当日数"
      && metric.semantic_status === "catalog_only" && !metric.quantity_kind && !metric.frequency;
    const header = {metric_code: metricCode, metric_name: text(atom.metric_name) || text(metric.name), date, unit,
      ...((atom.value_policy ?? metric.value_policy) === "source_raw_v1" && !metric.source_value_encoding
        ? {source_unit_notice: "历史原值缺少已核验的源单位，不可自行换算。"} : {}),
      ...(observationDateOnly ? {date_role: "observation_only", measurement_period: "unconfirmed"} : {}),
      ...pick(compactInquiryMetric(metric), ["source_metric_code", "base_name", "description", "explanation", "quantity_kind", "frequency",
        "semantic_source", "semantic_status", "limitations", "source_value_encoding", "base_metric_code", "comparison_period"]),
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
    const table = tables.get(key) ?? {...header, columns: ["ref", "org", "value"], rows: [], step_ids: []} as EvidenceTable;
    const alias = aliases.get(ref) ?? ref;
    table.rows.push([alias, org, text(atom.display)]);
    // 单行可直接选用展示引用。多行仍按原有列与机构定位，不能共用首行的引用。
    if (table.rows.length === 1 && aliases.has(ref) && atom.type === "fact" && !unknownScale) {
      table.answer_ref = "{{" + alias + (difference ? "|change" : "") + "}}";
    } else delete table.answer_ref;
    // 表内为已换算的展示值。小批量事实同时提供原始十进制串，避免以舍入结果反推原值。
    if (atom.type === "fact" && numericAtoms.length <= 12 && text(atom.display) !== text(atom.value))
      sourceValues[alias] = text(atom.value);
    table.step_ids = [...new Set([...table.step_ids, ...strings(atom.step_ids)])]; tables.set(key, table);
    if (atom.type === "calculation") calculations.push({ref: aliases.get(ref) ?? ref,
      ...pick(atom, ["calculation", "formula", "method"]), input_refs: inputs(atom).map(input => aliases.get(input) ?? input)});
  }
  const byRef = new Map(atoms.map(atom => [text(atom.ref), atom])), rankingOrder = new Map<string, number>();
  // 比较关系由服务端按原始精度核验，仅把两端都可引用的事实映射到表内短引用。
  const comparisonGroups = rows(evidence.comparison_groups).flatMap(group => {
    const refs = strings(group.input_refs);
    if (refs.length !== 2 || refs[0] === refs[1] || refs.some(ref => {
      const atom = byRef.get(ref);
      return atom?.type !== "fact" || atom.metric_code !== group.metric_code || !aliases.has(ref)
        || unavailable.has(ref) || unknownRawScale.has(ref) || directionOnly.has(ref);
    })) return [];
    return [{...pick(group, ["kind", "metric_code", "relation", "period", "role", "directions", "direction", "rate_comparable"]),
      input_refs: refs.map(ref => aliases.get(ref))}];
  });
  // 模型只需一条可展示的短引用。完整机构集合由回执保留，报告端独立复算。
  const samples = rows(evidence.sample_counts).flatMap(item => {
    const alias = aliases.get(text(item.ref));
    if (!alias || !inputs(item).length || inputs(item).some(ref => !aliases.has(ref) || unavailable.has(ref)))
      return [];
    return [{...pick(item, ["metric_code", "date", "value", "unit"]), ref:alias + "|sample_count"}];
  });
  const findings = atoms.filter(atom => {
    const kind = text(atom.judgment_kind);
    const direction = kind === "comparison_direction" || kind === "baseline_divergence";
    return kind && inputs(atom).every(ref => direction && directionOnly.has(ref)
      || !unavailable.has(ref) && !(direction && unknownRawScale.has(ref)));
  })
    .map(atom => {
      const refs = inputs(atom);
      const ranked = atom.judgment_kind === "ranking" ? refs.map(ref => byRef.get(ref)).filter(item => item?.type === "fact"
        && item.org_code === atom.org_code && item.date === atom.date) : [];
      const subject = ranked.length === 1 ? ranked[0] : undefined;
      // 全体比较依据保存在原回执；模型只需本条排名对应的事实和后端已算好的名次。
      if (subject) {
        const ref = aliases.get(text(subject.ref)) ?? text(subject.ref);
        if (!rankingOrder.has(ref)) rankingOrder.set(ref, rankingOrder.size);
      }
      // 每行保留排名对象，避免模型沿用首行名次。依据列表仍只展示该行对应的事实引用。
      const ref = aliases.get(text(atom.ref)) ?? text(atom.ref);
      return {ref,
        ...(subject ? {rank_ref:"{{" + ref + "|format=ranking}}"} : {}),
        ...pick(atom, ["judgment_kind", "display", "rank", "position", "org_code", "date", "step_ids",
          "higher_count", "lower_count", "equal_count", "mean", "difference_from_mean", "median", "difference_from_median"]),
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
  const boundary = record(evidence.verified_findings) ? text(evidence.verified_findings.boundary) : "";
  const followupByCode = new Map<string, Row | undefined>();
  for (const item of rows(evidence.followup_metrics)) {
    const code = text(item.code);
    if (code) followupByCode.set(code, followupByCode.has(code) ? undefined : item);
  }
  // 下钻候选只带回正式目录关系和短引用，不能将候选当作本批已查到的数值。
  const queried = new Set(numericAtoms.filter(atom => atom.type === "fact" &&
    (!unavailable.has(text(atom.ref)) || directionOnly.has(text(atom.ref)))).map(atom => text(atom.metric_code)));
  const followupMetrics = rows(evidence.candidate_map).flatMap((metric): Row[] => {
    const binding = followupByCode.get(text(metric.code));
    if (!binding) return [];
    const parent = text(binding.comparison_parent_code);
    // 候选需要当前可见的父项实值。目录说明不能替代未查询或已失效的分支。
    if (parent && (!queried.has(parent) || drillParents && !drillParents.has(parent))) return [];
    const anchor = text(binding.navigation_parent_code);
    const alias = text(metric.binding_ref);
    const signed = record(evidence.binding_map) ? evidence.binding_map[alias] : undefined;
    const matches = signed === binding.binding_ref || (!anchor && signed === undefined && alias === binding.binding_ref);
    if (!/^k\d+$/u.test(alias) || !text(binding.binding_ref) || !matches) return [];
    if (!anchor && !parent) {
      const base = text(binding.base_metric_code);
      const period = text(binding.comparison_period), growth = text(binding.growth_period);
      if (base && (!queried.has(base) || Boolean(period) === Boolean(growth) ||
          !["mom", "yoy", "ytd"].includes(period || growth))) return [];
      if (base && !signed) return [];
      const item = compactInquiryMetric(metric);
      // 不把目录检索时的其他父项、旧期间等带进本次签发的候选。
      delete item.base_metric_code;
      delete item.comparison_period;
      delete item.growth_period;
      if (base)
        return [{...item, base_metric_code: base, ...(growth ? {growth_period: growth} : {comparison_period: period})}];
      return [item];
    }
    if ((anchor && parent) || !queried.has(anchor || parent)) return [];
    if (anchor)
      return [{...compactInquiryMetric(metric), navigation_parent_code: anchor, usage: "navigation_only"}];
    return [{...compactInquiryMetric(metric), comparison_parent_code: parent,
      comparison_period: binding.comparison_period}];
  });
  const recovery = [...new Set([...missing.values()].map(metric => unavailableRecovery(metric.reason, metric.data_status)))];
  if (followupMetrics.some(metric => metric.comparison_parent_code)) {
    const elapsed = activeRoundExecution()?.snapshot().total_ms;
    const timing = elapsed === undefined || elapsed === null ? "" : "本次取证返回时用户已等待约" + Math.round(elapsed / 1000) + "秒。";
    recovery.push(timing + "followup_metrics 是同基期的可选线索，comparison_parent_code 指向上级变动额，不能证明构成、贡献或成因。已有依据能解释主要差异就交付，进一步的调查价值写进 investigation。仍缺关键证据才按需 observe。");
  }
  // 排名按所选指标执行。仅依据本次回执里的正式候选提示补查，不能把余额榜解释成增速榜。
  const steps = record(evidence.plan) ? rows(evidence.plan.steps) : [];
  if (steps.some(step => step.method === "filter") && !steps.some(step => step.method === "ranking"))
    recovery.push("仅执行阈值筛选，未核实名次。正文用筛选结论引用，是否展开名单已由查询的 filter_output 声明。名单顺序不表示排名；若要求筛选后的名次，说明未能核实，不能将名单前几行当作榜单。");
  const ranking = steps.some(step => step.method === "ranking" && strings(step.comparisons).length);
  const periods = new Set(steps.flatMap(step =>
    step.method === "compare" || step.method === "ranking" ? strings(step.comparisons) : []));
  if (periods.size && (ranking || evidence.result_completeness === "partial")) {
    // 目录候选的比较期间来自正式绑定；旧专题才需要 analysis_hint 补充。
    const alternatives: string[] = [];
    let hasRate = false;
    for (const metric of followupMetrics) {
      const hint = record(metric.analysis_hint) ? metric.analysis_hint : undefined;
      if (queried.has(text(metric.code)) || !text(metric.binding_ref)) continue;
      const binding = followupByCode.get(text(metric.code));
      const matchingHint = hint && periods.has(text(hint.comparison)) && queried.has(text(metric.source_metric_code));
      if (periods.has(text(binding?.comparison_period)) || (matchingHint && hint.comparison_role === "difference"))
        alternatives.push(text(metric.binding_ref));
      if (periods.has(text(binding?.growth_period)) || (matchingHint && hint.comparison_role === "rate"))
        hasRate = true;
    }
    if (ranking && (alternatives.length || hasRate))
      recovery.push("comparisons 只标记比较期间，这份排名仍按所选指标排序。若问排名的口径不同，改用对应的正式指标重新 ranking。");
    if (hasRate)
      recovery.push("若问增速，followup_metrics 有同期间正式增幅候选。取值用 observe，跨机构排位直接用 ranking 核验增幅。不能用当期余额替代基期分母。");
    if (!ranking && alternatives.length)
      recovery.push(`两期观测未能完整比较。若需回答变动额，按实际统计日用 observe 核验对应正式增量 ${alternatives.join("、")}。可同批选增幅，comparisons 填所选期间（本次 ${[...periods].join("、")}）。缺基期原值仅限制复算，增量不能代替增幅。`);
  }
  if ([...tables.values()].some(table => table.date_role === "observation_only"))
    recovery.push("observation_only 的引用只证明该机构在报表日的指标值。普通查值和报表日所属时期可直接回答。若还问期间发生额，单独核对目录描述是否明确起算日、截止日和累计口径，并与所问区间逐一对齐。公式、报表来源、报表所在月份和有数天数均不能证明累计区间。未核实前不能假设按日或按年累计，不能把该值写成区间金额或擅自相减；说明区间金额无法确认及缺少的依据。");
  if (evidence.common_date_status === "missing" || evidence.common_date_status === "unverified")
    recovery.push("当前没有已核实的整组共同日。各自最新取值仅供参考，须使用各自实际统计日。");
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
      // 缺数也是可引用的事实。仅将完整回执中的原子与已核实的缺口一一对应，整批编号不能用作数值引用。
      if (evidence.date_selection !== "latest_common" && queryExecution.data_status === "no_values" &&
          !evidence.has_fact_conflicts && !rows(evidence.inquiry_issues).length) {
        const reasons = new Set(strings(evidence.gaps));
        const gaps = atoms.flatMap(atom => {
          const ref = aliases.get(text(atom.ref));
          const display = text(atom.display);
          return ref && atom.type === "gap" && display && reasons.has(display)
            ? [{gap_ref: ref, display}] : [];
        });
        if (gaps.length) {
          queryExecution.gaps = executionTables(gaps);
          recovery.push("说明缺数时直接在 analysis_answer 中引用 gap_ref。evidence_ref 仅标识整批查询，不能放入正文占位符。");
        }
      }
      recovery.push("查询已执行，本次已查范围没有数值；据实说明机构、指标和期间的缺口，不把缺数当服务失败重试，不更换用户指定的期间。其他尚未查询的必要部分仍可继续取数。");
    }
  }
  const availability = record(evidence.data_availability) ? evidence.data_availability : undefined;
  const missingScopes = rows(availability?.queries).flatMap(query=>rows(query.missing));
  if (comparisonGroups.length)
    recovery.push("需要量化同指标差距时，按 comparison_groups 的两端用 analysis_calculate(operation=compare)，current_ref 为被减数、base_ref 为减数。在表格中引用 difference，不手算、不列算式。");
  if (rankingOrder.size)
    recovery.push("评价同业位置，从 ranking_focus 选所问行和有意义的参照。在 body 同一段直接放 answer_ref、rank_ref 及所需 statistics 的 ref，名次、数值和家数都用引用。median 是有数机构中位数，difference_from_median 是本机构减中位数，符号反映相对位置。higher_count 和 lower_count 是严格高于和低于本机构的家数，equal_count 含本机构。名次及统计只用 findings 同一排名行已返回的字段，不估算，不交给 analysis_calculate。缺少参照需说明限制，不能据此评级。");
  if (steps.some(step => step.method === "ranking") && missingScopes.length && strings(evidence.gaps).length)
    recovery.push("排名只覆盖有有效值的机构。交付时系统会注明缺数范围，正文只需说明实际参评范围及对结论的影响，不要再次列名单。");
  // 原始缺数范围仍在回执；模型仅接收有界摘要，避免缺数名单挤占上下文。
  const money = [...tables.values()].find(table => table.unit === "元" && table.value_policy !== "source_raw_v1"
    && table.rows[0]?.[0] && sourceValues[table.rows[0][0]])?.rows[0]?.[0];
  if (money)
    recovery.push(`金额展示按题意选单位。例如要求亿元时用 {{${money}|format=money|unit=亿元}}，普通引用默认万元。明确要求两位小数也使用 money，单位可选元、万元、亿元。`);
  if (Object.keys(sourceValues).length)
    recovery.push("source_values 是未换算的原值。回答原值请用 {{引用|format=raw}}，普通引用只显示换算值，不得代替原值或反推存储编码。");
  return {...(Object.keys(sourceValues).length ? {source_values: sourceValues} : {}),...scope, ...(availability ? {data_availability:{status:availability.status,
      missing_scope:missingScopes.slice(0,12),missing_scope_truncated:missingScopes.length>12 || rows(availability.queries).some(q=>q.missing_scope_truncated===true)}} : {}),
    result_completeness:evidence.result_completeness ?? (evidence.complete === true ? "complete" : evidence.complete === false ? "partial" : "unknown"),
    query_execution: queryExecution, ...(boundary ? {finding_boundary: boundary} : {}),
    ...(recovery.length ? {recovery} : {}),
    evidence_ref: evidenceRef, organizations, tables: [...tables.values()], unavailable_metrics: [...missing.values()],
    ...(comparisonGroups.length ? {comparison_groups: comparisonGroups} : {}),
    ...(samples.length ? {sample_counts: samples} : {}),
    findings, calculations,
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

/** 只引用本次实际发送给模型的同轮定义。跨检索、跨页共享，仍保留匹配位置和口径差异。 */
function projectCatalogPages(value: unknown, known: Map<string, Row>): unknown {
  if (!record(value) || !Array.isArray(value.results)) return value;
  function project(item: unknown, relation = false) {
    if (!record(item)) return item;
    const identity = relation ? {id: text(item.id)}
      : {binding_ref: text(item.binding_ref), code: text(item.code)};
    if (!Object.values(identity).every(Boolean)) return item;
    const key = JSON.stringify(identity);
    const descriptor = relation ? item : compactInquiryMetric(item);
    if (!known.has(key)) known.set(key, descriptor);
    else if (isDeepStrictEqual(known.get(key), descriptor)) return identity;
    return descriptor;
  }
  if (Array.isArray(value.items)) value.items = value.items.map(item => project(item));
  for (const page of value.results) {
    if (!record(page)) continue;
    for (const field of ["related_metrics", "relations"]) {
      const items = page[field];
      if (Array.isArray(items)) page[field] = items.map(item => project(item, field === "relations"));
    }
  }
  return value;
}

/** 只列所问机构这一行已有的统计项。排名列以签发的判断为来源，不能套在原值引用上。 */
function rankingFocus(value: Row, full: unknown): Row {
  if (!record(full) || full.run_ref !== value.run_ref || full.inquiry_scope_role ||
      !record(full.inquiry_target_snapshot) || !record(full.inquiry_target_snapshot.organizations)) return value;
  const targets = strings(full.inquiry_target_snapshot.organizations.codes);
  if (targets.length !== 1) return value;
  const selections = rows(value.findings).flatMap(finding => {
    if (finding.judgment_kind !== "ranking" || finding.org_code !== targets[0] ||
        !text(finding.ref) || strings(finding.input_refs).length !== 1) return [];
    const ref = text(finding.ref);
    const fields = ["higher_count","lower_count","equal_count","mean","median","difference_from_mean","difference_from_median"];
    const statistics = Object.fromEntries(fields.flatMap(field =>
      finding[field] === null || finding[field] === undefined ? [] :
        [[field, {value: finding[field], ref: "{{" + ref + "|" + field + "}}"}]]));
    // 同一排名的指标值与名次使用不同引用。只为当前表中可展示的原值提供入口。
    const [subject] = strings(finding.input_refs);
    const table = rows(value.tables).find(row =>
      row.metric_code === finding.metric_code && row.date === finding.date &&
      Array.isArray(row.rows) && row.rows.some(cells =>
        Array.isArray(cells) && cells[0] === subject && cells[1] === finding.org_code));
    return [{...pick(finding,["org_code","metric_code","date","rank","position"]),
      ...(table?.reference_usage === "value_only" && !table.source_unit_notice
        ? {answer_ref:"{{" + subject + "}}"} : {}),
      rank_ref:"{{" + ref + "|format=ranking}}", statistics}];
  });
  return selections.length ? {...value, ranking_focus:selections} : value;
}

/** 单日单机构的完整观察只在发给模型的副本里合并重复定义。保留逐项口径、原值、
 * 正式身份和限制；失败、截断、缺数或复杂步骤仍需要执行明细来判断如何补查。 */
function observationView(value: Row, full: unknown): Row {
  const execution = value.query_execution;
  const steps = record(value.plan) ? rows(value.plan.steps) : [];
  if (!record(full) || full.run_ref !== value.run_ref || full.execution_mode !== "inquiry" ||
      !full.inquiry_target_snapshot || full.complete !== true || value.result_completeness !== "complete" ||
      !record(execution) || execution.status !== "completed" || execution.truncated !== false ||
      execution.failed !== 0 || execution.unfinished !== 0 || execution.data_status !== "available" ||
      !record(value.data_availability) || value.data_availability.missing_scope_truncated !== false ||
      rows(value.data_availability.missing_scope).length || !Array.isArray(value.gaps) || value.gaps.length ||
      !Array.isArray(value.unavailable_metrics) || value.unavailable_metrics.length ||
      !record(value.organizations) || Object.keys(value.organizations).length !== 1 ||
      value.date_selection !== "exact" || strings(value.actual_dates).length !== 1 ||
      !steps.length || steps.some(step => step.method !== "observe") || !rows(full.tasks).length ||
      rows(full.tasks).some(task => task.status !== "succeeded" || task.truncated !== false ||
        task.error_code || !record(task.data_availability) || task.data_availability.status !== "available" ||
        task.data_availability.null_value_count !== 0)) return value;
  const batch = {...execution};
  delete batch.tasks;
  const compact = (item: Row) => {
    const row = {...item};
    if (row.base_metric_code && row.base_metric_code === row.source_metric_code) delete row.source_metric_code;
    if (isDeepStrictEqual(row.limitations, value.limitations)) delete row.limitations;
    if (row.description === "") delete row.description;
    return row;
  };
  const result: Row = {...value, query_execution: batch, tables: rows(value.tables).map(compact)};
  // 多个基期的短引用常交错排列。按签发基期给模型一份索引，仍由它选择比较对象。
  // 相同基期并不授予可比、构成或因果关系，单位及精度仍由正式交付核实。
  if (full.inquiry_attribution_goal === "cause") {
    const grouped = new Map<string, string[][]>();
    for (const table of rows(value.tables)) {
      const period = text(table.comparison_period);
      const row: unknown = Array.isArray(table.rows) && table.rows.length === 1 ? table.rows[0] : undefined;
      if (!["yoy", "mom", "ytd"].includes(period) || table.comparison_role !== "difference" ||
          table.reference_usage !== "change_or_value" || table.date !== strings(value.actual_dates)[0] ||
          !text(table.base_name) || !Array.isArray(row) || !text(row[0]) ||
          !Object.hasOwn(value.organizations, text(row[1]))) continue;
      const group = grouped.get(period) ?? [];
      group.push([text(row[0]), text(table.base_name)]);
      grouped.set(period, group);
    }
    if (grouped.size > 1) result.differences_by_period = Object.fromEntries(grouped);
  }
  const choices = rows(value.followup_metrics);
  if (choices.length > 1) {
    const common: Row = {};
    for (const key of ["semantic_status", "semantic_source", "methods", "limitations", "unit"]) {
      const shared = choices[0]?.[key];
      if (shared !== undefined && choices.every(item => isDeepStrictEqual(item[key], shared)))
        common[key] = shared;
    }
    const defaults = compact(common);
    if (Object.keys(defaults).length) result.followup_defaults = defaults;
    result.followup_metrics = choices.map(item => {
      const row = compact(item);
      for (const key of Object.keys(common)) delete row[key];
      return row;
    });
  }
  return result;
}

function projectEvidence(value: unknown, full: unknown, seen: Map<string, Row>): unknown {
  if (!record(value)) return value;
  if (value.protocol_version === 2 && record(value.state)) {
    const raw = record(full) && record(full.state) ? full.state.evidence : undefined;
    return {...value, state: {...value.state, evidence: projectEvidence(value.state.evidence, raw, seen)}};
  }
  if (value.kind === "semantic_results" && Array.isArray(value.results)) {
    const sources = record(full) ? rows(full.results) : [];
    return {...value, results: value.results.map(item => projectEvidence(item,
      record(item) ? sources.find(source => source.run_ref === item.run_ref) : undefined, seen))};
  }
  if (value.kind !== "analysis_evidence" || value.status !== "succeeded") return value;
  if (Array.isArray(value.tables)) {
    // 只复用这一份实际发送上下文中已有的原文。压缩裁掉前文后，第一份仍完整交付。
    const ref = text(value.evidence_ref);
    if (!ref || !text(value.run_ref)) return value;
    if (!seen.has(ref)) seen.set(ref, value);
    else if (isDeepStrictEqual(seen.get(ref), value)) {
      return {kind: "inquiry_query_reuse", status: "succeeded", evidence_ref: ref,
        run_ref: value.run_ref, no_new_evidence: true};
    }
    return rankingFocus(observationView(value, full), full);
  }
  const body = rows(value.payloads).find(payload => payload.kind === value.kind && typeof payload.evidence_ref === "string");
  const ref = text(value.evidence_ref) || text(body?.evidence_ref);
  if (!/^e[1-9]\d*$/u.test(ref)) return value;
  const source = record(full) && full.kind === value.kind && full.run_ref === value.run_ref ? full : value;
  // 老历史可能只保存已过滤的短引用正文；没有完整原子集合时不能重新签发编号。
  if (rows(source.evidence_items).some(atom => /^e[1-9]\d*\.[vj][1-9]\d*$/u.test(text(atom.ref)))) return value;
  return rankingFocus({...inquiryEvidenceView(source, ref)}, source);
}

type ToolSchemas = readonly {name: string; parameters: unknown}[];

/** SDK 的多余属性错误只给出父路径。只用工具声明过的字段说明错位，不回显参数值。 */
function misplacedPaths(args: Row, schema: unknown, error: string): string[] {
  const parents = new Set(Array.from(error.matchAll(/^ {2}- ([\w.]+): must not have additional properties$/gm),
    match => match[1]));
  if (!parents.size) return [];
  const locations = new Map<string, Set<string>>();
  const misplaced = new Map<string, string>();
  // 只沿受信工具声明下行。数组下标仅用于精确对照 SDK 报错，提示使用通用路径。
  function visit(node: unknown, value: unknown, path = "", actual = "") {
    if (!record(node)) return;
    if (Array.isArray(node.anyOf))
      for (const option of node.anyOf) visit(option, value, path, actual);
    if (node.items) {
      if (Array.isArray(value) && value.length)
        value.forEach((item, i) => visit(node.items, item, path + "[]", actual + "." + i));
      else visit(node.items, undefined, path + "[]", actual);
    }
    if (!record(node.properties)) return;
    const fields = node.properties;
    const object = record(value) ? value : undefined;
    const prefix = path ? path + "." : "";
    if (object && node.additionalProperties === false && parents.has(actual || "root"))
      for (const key of Object.keys(object))
        if (!Object.hasOwn(fields, key)) misplaced.set(prefix + key, key);
    for (const [name, field] of Object.entries(fields)) {
      const paths = locations.get(name) ?? new Set<string>();
      paths.add(prefix + name);
      locations.set(name, paths);
      visit(field, object?.[name], prefix + name, actual ? actual + "." + name : name);
    }
  }
  visit(schema, args);
  return [...misplaced].flatMap(([path, key]) => {
    // 目标变更、逐项覆盖、本批取数权限不同。错层名单缺少操作，不能按同名字段迁移。
    if (path === "target_change.org_names" || path === "target_change.scope" ||
        path === "target_change.organizations.org_names") {
      return [path + " 不在此层。改变目标用 target_change.organizations，mode=replace 替换或 add 追加，名单填 names。沿用则省略。"];
    }
    const choices = locations.get(key);
    return choices && !choices.has(path) ? [`${path} 请按用途核对 ${[...choices].join(" 或 ")}`] : [];
  });
}

/** 仅压缩 SDK 明确未执行的参数错误，保留字段约束；原会话仍保存完整参数用于诊断。 */
export function validationFailures(messages: readonly AgentMessage[], tools: ToolSchemas) {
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
    const paths = misplacedPaths(call.arguments, tools.find(tool => tool.name === call.name)?.parameters, error);
    const hint = paths.length ? ` 错放字段请核对路径：${paths.join("、")}。` : "";
    failures.set(message.toolCallId, `${error}\n该调用未执行，失败参数已从发送副本移除。请按原问题及工具定义修正参数。${hint}`);
  }
  return failures;
}

/** 历史只沿用每条回执签发时的别名，不以本轮证据顺序重新编号。宿主先筛选可访问历史。 */
export function projectInquiryMessages(messages: readonly AgentMessage[], tools: ToolSchemas = []): AgentMessage[] {
  const failures = validationFailures(messages, tools);
  const seen = new Map<string, Row>();
  const catalog = new Map<string, Row>();
  return messages.map(message => {
    if (message.role === "user") {
      seen.clear();
      catalog.clear();
    }
    if (message.role === "assistant" && message.content.some(block => block.type === "toolCall" && failures.has(block.id)))
      return {...message, content: message.content.map(block => block.type === "toolCall" && failures.has(block.id)
        ? {...block, arguments: {}} : block)};
    const failure = message.role === "toolResult" ? failures.get(message.toolCallId) : undefined;
    if (failure !== undefined) return {...message, content: [{type: "text", text: failure}]};
    if (message.role !== "toolResult" || message.isError || message.content.length !== 1 || message.content[0]?.type !== "text") return message;
    let value: unknown;
    try {value = JSON.parse(message.content[0].text);} catch {return message;}
    // value 是从原消息解析出的独立副本，复用目录与审计仍然读取完整回执。
    const view = message.toolName === "analysis_catalog" ? inquiryCatalogView(value)
      : message.toolName === "metric_search" ? projectCatalogPages(value, catalog)
      : projectEvidence(value, message.details, seen);
    const projected = JSON.stringify(view);
    return projected === message.content[0].text ? message : {...message, content: [{type: "text", text: projected}]};
  });
}
