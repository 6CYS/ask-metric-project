import { isDeepStrictEqual } from "node:util";
import { Check } from "typebox/value";
import {
  calculationSchema,
  calculateScope,
  scopeFacts,
} from "../business-context/organizationSet.js";
import { isInquiryCalculation } from "../inquiry/calculationTool.js";
import { isDiscovery, validRequest } from "../inquiry/discovery.js";
import { safeFragment } from "../logReview.js";
import type { ProjectedMessage } from "../sessionProjection.js";

type Row = Record<string, unknown>;
type Tool = Extract<ProjectedMessage, { role: "tool" }>;
const record = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const records = (v: unknown): v is Row[] => Array.isArray(v) && v.every(record);
const text = (v: unknown) => safeFragment(v, 512, "regression");
const decimal = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(v) &&
  Number.isFinite(Number(v));

// 机构回执只有授权编码，不能用回答正文反向拼出机构名称。
export function scopeEvidence(report: Row, tools: Tool[], operation: string) {
  const history = report.discovery_sources ?? report.history_sources;
  if (
    !record(history) ||
    !Array.isArray(history.organizationScopes) ||
    !history.organizationScopes.every(
      (group: unknown) =>
        Array.isArray(group) &&
        group.length &&
        group.every((code: unknown) => typeof code === "string" && code.trim()),
    )
  )
    return;
  const codes: unknown[] = history.organizationScopes.flat();
  if (new Set(codes).size !== codes.length || history.membership_codes !== undefined) return;
  const calculation = history.calculation;
  if (
    calculation !== undefined &&
    (!Check(calculationSchema, calculation) ||
      !isDeepStrictEqual(calculateScope(calculation).result, codes))
  )
    return;
  const scope = {
    organization_count: codes.length,
    ...(calculation ? { set_operation: scopeFacts(calculation, new Map(), true) } : {}),
  };
  if (!report.metric_request && !report.discovery_sources) {
    if (report.reply_type !== "organization_scope" || (!codes.length && !calculation)) return;
    return scope;
  }
  const proof = tools
    .filter((t) => !t.is_error)
    .map((t) => t.details)
    .reverse()
    .find(isDiscovery);
  if (
    !proof ||
    proof.operation_id !== operation ||
    !validRequest(proof.request) ||
    !isDeepStrictEqual(proof.history_sources, history) ||
    (!report.discovery_sources && !isDeepStrictEqual(report.metric_request, proof.request))
  )
    return;
  const { request, facts, summary_only } = proof;
  if (
    facts.failed ||
    facts.limitation ||
    facts.failed_codes?.length ||
    (request.mode !== "examples" && !codes.length) ||
    (request.mode === "examples" &&
      facts.total !== facts.groups.reduce((sum, g) => sum + g.total, 0))
  )
    return;
  const groups = [];
  for (const group of facts.groups) {
    const unit = request.mode === "examples" ? text(group.label) : undefined;
    const items = summary_only ? undefined : group.items.map((item) => text(item.metric_name));
    if (
      (request.mode === "examples" && !unit) ||
      group.items.length > group.total ||
      items?.some((item) => !item)
    )
      return;
    // 逐家回执的 label 是机构编码。保留授权集合内的序号，不能当作名称发送。
    const position = request.mode === "each" ? codes.indexOf(group.label) + 1 : undefined;
    if (position === 0) return;
    groups.push({
      unit,
      organization_index: position,
      count: group.total,
      has_more: group.has_more,
      items,
    });
  }
  if (
    request.mode === "each"
      ? groups.length !== codes.length ||
        new Set(groups.map((g) => g.organization_index)).size !== codes.length
      : request.mode !== "examples" && groups.length !== 1
  )
    return;
  return {
    ...(proof.scope ? scope : {}),
    catalog: { ...request, total: facts.total, summary_only, groups },
  };
}

// 仅把终稿引用转换成本次材料中的来源序号、行号，不能把候选图表和未选中的计算过程当成交付。
type Position = { index: number[]; atom: Row; run: unknown };
function chartEvidence(chart: Row, positions: Map<string, Position>) {
  const { type, source_refs: refs } = chart;
  const title = text(chart.title),
    unit = text(chart.unit);
  const dates: unknown = type === "pie" ? [chart.date] : chart.dates;
  if (
    !title ||
    !unit ||
    !Array.isArray(dates) ||
    !dates.length ||
    new Set(dates).size !== dates.length ||
    !dates.every((d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(d)) ||
    !Array.isArray(refs) ||
    refs.length > 24 ||
    new Set(refs).size !== refs.length
  )
    return;
  const rows = refs.map((ref: unknown) =>
    typeof ref === "string" ? positions.get(ref)?.index : undefined,
  );
  if (rows.some((r) => !r)) return;
  const common = { type, title, unit, dates, rows };
  if (type === "grouped_bar") {
    if (!Array.isArray(chart.categories) || !records(chart.series)) return;
    const categories = chart.categories.map(text);
    if (
      categories.length < 2 ||
      categories.some((c) => !c) ||
      new Set(categories).size !== categories.length ||
      chart.series.length < 2 ||
      dates.length !== 1 ||
      rows.length !== categories.length * chart.series.length
    )
      return;
    const series = [];
    for (const s of chart.series) {
      const name = text(s.name);
      if (
        !name ||
        !records(s.points) ||
        s.points.length !== categories.length ||
        !s.points.every((p) => decimal(p.value) && text(p.display))
      )
        return;
      series.push({ name, values: s.points.map((p) => p.value) });
    }
    if (new Set(series.map((s) => s.name)).size !== series.length) return;
    return { ...common, categories, series };
  }
  if (
    (type !== "line" && type !== "bar" && type !== "pie") ||
    !records(chart.points) ||
    chart.points.length < 2 ||
    (type === "pie" && chart.points.length > 20) ||
    dates.length !== (type === "line" ? chart.points.length : 1) ||
    rows.length !== chart.points.length + (type === "pie" ? 1 : 0)
  )
    return;
  const points = [];
  for (const [i, p] of chart.points.entries()) {
    const name = text(p.name);
    if (
      !name ||
      !decimal(p.value) ||
      !text(p.display) ||
      (type === "line" && (dates[i] !== name || (i > 0 && name <= String(dates[i - 1])))) ||
      (type === "pie" &&
        (Number(p.value) < 0 ||
          typeof p.share !== "string" ||
          !/^\d+(?:\.\d+)?%$/u.test(p.share) ||
          Number(p.share.slice(0, -1)) > 100))
    )
      return;
    points.push({ name, value: p.value, ...(type === "pie" ? { share: p.share } : {}) });
  }
  if (
    new Set(points.map((p) => p.name)).size !== points.length ||
    (type === "pie" && !points.some((p) => Number(p.value) > 0))
  )
    return;
  return { ...common, points };
}

function calculationEvidence(
  atom: Row,
  tools: Tool[],
  positions: Map<string, Position>,
  operation: string,
) {
  const matches = tools
    .filter((t) => !t.is_error)
    .map((t) => t.details)
    .filter(isInquiryCalculation)
    .filter(
      (r) =>
        r.execution_turn_id === operation &&
        r.calculation_ref.calculation_id === atom.calculation_id,
    );
  const receipt = matches[0],
    item = receipt?.evidence_items.find((x) => x.ref === atom.ref);
  if (
    matches.length !== 1 ||
    !receipt ||
    !item ||
    typeof item.formula !== "string" ||
    !item.formula.trim() ||
    item.formula.length > 512 ||
    (item.bindings !== undefined && !record(item.bindings)) ||
    !decimal(item.value) ||
    atom.value !== item.value ||
    atom.unit !== item.unit ||
    atom.formula !== item.formula ||
    !isDeepStrictEqual(atom.input_refs, item.input_refs) ||
    !isDeepStrictEqual(atom.bindings, item.bindings)
  )
    return;
  const bindings = item.bindings ?? { current: item.input_refs[0], base: item.input_refs[1] };
  const variables = new Map<string, string>(),
    inputs: Record<string, number[]> = {};
  for (const [name, ref] of Object.entries(bindings)) {
    const position = ref && positions.get(ref),
      input = receipt.inputs[name];
    if (
      !position ||
      position.atom.type !== "fact" ||
      !input ||
      input.ref !== ref ||
      input.fact_id !== position.atom.fact_id ||
      input.value !== position.atom.value ||
      typeof position.run !== "string" ||
      !receipt.run_refs.includes(position.run)
    )
      return;
    const alias = "v" + (variables.size + 1);
    variables.set(name, alias);
    inputs[alias] = position.index;
  }
  if (
    !variables.size ||
    !isDeepStrictEqual(Object.values(bindings).sort(), [...item.input_refs].sort())
  )
    return;
  // 变量名由调用方提供，改成本地代号；仅透传计算器支持的运算符和函数。
  const expression = item.formula.replace(/[A-Za-z_][A-Za-z0-9_]*/gu, "");
  if (/[^+*/(),\s-]/u.test(expression)) return;
  const formula = item.formula.replace(
    /[A-Za-z_][A-Za-z0-9_]*/gu,
    (name) =>
      variables.get(name) ?? (["abs", "sum", "avg", "min", "max"].includes(name) ? name : "?"),
  );
  if (formula.includes("?")) return;
  const encoding = atom.value_encoding;
  return {
    formula,
    inputs,
    value: item.value,
    unit: text(item.unit),
    value_encoding: encoding === "ratio" || encoding === "percent" ? encoding : undefined,
  };
}

// 归因图与常规图分开签发。只投影诊断视图展示的节点，内部指标编码仅用于去重。
function lineageEvidence(graph: unknown) {
  if (!record(graph) || !record(graph.parent) || !records(graph.children) || !graph.children.length)
    return;
  const org = text(graph.org_name),
    date = text(graph.date),
    comparison = text(graph.comparison);
  if (!org || !date || !comparison) return;
  const codes = new Set<string>();
  const nodes = [];
  for (const node of [graph.parent, ...graph.children]) {
    const code = node.metric_code,
      name = text(node.metric_name),
      change = text(node.change_display);
    if (
      typeof code !== "string" ||
      !code.trim() ||
      codes.has(code) ||
      !name ||
      !change ||
      !decimal(node.change_raw) ||
      (node.contribution_pct !== undefined && !decimal(node.contribution_pct)) ||
      (node.balance_display !== undefined && !text(node.balance_display))
    )
      return;
    codes.add(code);
    nodes.push({
      name,
      change,
      balance: text(node.balance_display),
      contribution_pct: node.contribution_pct,
    });
  }
  return { org, date, comparison, parent: nodes[0], children: nodes.slice(1) };
}

export function reportEvidence(report: Row, selected: Row[], tools: Tool[], operation: string) {
  const positions = new Map<string, Position>();
  for (const [i, source] of selected.entries()) {
    if (!records(source.evidence_items)) continue;
    let row = 0;
    for (const atom of source.evidence_items) {
      if (atom.type !== undefined && atom.type !== "fact" && atom.type !== "calculation") continue;
      row++;
      if (typeof atom.ref !== "string") continue;
      if (positions.has(atom.ref)) return;
      positions.set(atom.ref, { index: [i + 1, row], atom, run: source.run_ref });
    }
  }
  const output = record(report.report) ? report.report : undefined;
  const graph =
    output &&
    record(output.presentation) &&
    output.presentation.version === 1 &&
    output.presentation.profile === "diagnostic"
      ? output.lineage
      : undefined;
  const lineage = lineageEvidence(graph);
  if (graph !== undefined && !lineage) return;
  const raw = output?.charts;
  if (raw !== undefined && !records(raw)) return;
  const charts = raw?.map((c) => chartEvidence(c, positions));
  if (charts?.some((c) => !c)) return;
  const calculations = [];
  if (report.evidence_items !== undefined && !records(report.evidence_items)) return;
  if (
    report.evidence_items === undefined &&
    tools.some((tool) => !tool.is_error && isInquiryCalculation(tool.details))
  )
    return;
  for (const atom of report.evidence_items ?? []) {
    if (atom.type !== "calculation" || positions.has(String(atom.ref))) continue;
    const calculation = calculationEvidence(atom, tools, positions, operation);
    if (!calculation) return;
    calculations.push(calculation);
  }
  const catalog = report.discovery_sources ? scopeEvidence(report, tools, operation) : {};
  if (!catalog) return;
  return { charts, lineage, ...(calculations.length ? { calculations } : {}), ...catalog };
}
