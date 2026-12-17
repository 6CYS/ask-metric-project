import { isDeepStrictEqual } from "node:util";
import { buildReportChart } from "./analysis/reportCharts.js";
import { isInquiryCalculation, type InquiryCalculation } from "./inquiry/calculationTool.js";
import { matchesCalculation, truncatedInteger } from "./inquiry/topics/decimal.js";
import { partialReportTextMatches } from "./tools/partialAnalysis.js";
import { receiptDelivery } from "./runtime/delivery.js";
import type { HistorySelections } from "./historySources.js";
import type { ProjectedMessage } from "./sessionProjection.js";

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const strings = (items: unknown): items is string[] =>
  Array.isArray(items) && items.every((item) => typeof item === "string" && !!item);

export type ToolReceipt = Extract<ProjectedMessage, { role: "tool" }>;

/** 明细金额可能已截为整数，仍需核实对应原值和来源坐标。 */
function partialReportOwned(
  d: Record<string, unknown>,
  atoms: Map<string, Record<string, unknown>>,
  scope: Set<string>,
) {
  const report = object(d.report);
  const owned = (values: unknown, check: (value: Record<string, unknown>) => boolean) =>
    values === undefined ||
    (Array.isArray(values) &&
      values.every((value) => {
        const record = object(value);
        return record && check(record);
      }));
  const known = (refs: unknown) => strings(refs) && refs.every((ref) => atoms.has(ref));
  if (
    !report ||
    !owned(
      d.evidence_items,
      (atom) => typeof atom.ref === "string" && isDeepStrictEqual(atom, atoms.get(atom.ref)),
    ) ||
    !owned(report.body_evidence, (item) => known(item.evidence_refs)) ||
    !owned(report.investigations, (item) => item.status === "unverified"
      && known(item.evidence_refs) && Array.isArray(item.evidence_refs) && item.evidence_refs.length === 1) ||
    (report.evidence_refs !== undefined && !isDeepStrictEqual(report.evidence_refs, d.run_refs)) ||
    (d.rows !== undefined && (!Array.isArray(d.rows) || d.rows.length !== d.row_count))
  )
    return false;
  const view = object(report.presentation);
  if (
    typeof report.summary !== "string" ||
    typeof d.public_answer !== "string" ||
    !owned(
      report.sections,
      (item) => typeof item.title === "string" && typeof item.text === "string",
    )
  )
    return false;
  const sections = Array.isArray(report.sections)
    ? report.sections.map(
        (item) => "**" + String(object(item)?.title) + "**\n\n" + String(object(item)?.text),
      )
    : [];
  if (!partialReportTextMatches(d, view?.scope, report.summary, sections)) return false;
  const coordinates = new Map<string, Record<string, unknown>[]>();
  for (const atom of atoms.values())
    if (atom.type === "fact") {
      const key = JSON.stringify([atom.org_code, atom.metric_code, atom.date]);
      const facts = coordinates.get(key) ?? [];
      facts.push(atom);
      coordinates.set(key, facts);
    }
  return owned(d.rows, (row) => {
    if (typeof row.org_code !== "string" || !scope.has(row.org_code)) return false;
    const facts = coordinates.get(JSON.stringify([row.org_code, row.metric_code, row.stat_date]));
    return !!facts?.some((atom) => {
      if (
        (row.org_name !== undefined && row.org_name !== atom.org_name) ||
        (row.metric_name !== undefined && row.metric_name !== atom.metric_name) ||
        (row.unit !== undefined && row.unit !== atom.unit) ||
        (row.raw_value !== undefined && row.raw_value !== atom.value)
      )
        return false;
      if (row.source_metric_value === undefined) return row.metric_value === atom.display;
      if (typeof atom.value !== "string" || row.source_metric_value !== atom.value) return false;
      try {
        return row.metric_value === truncatedInteger(atom.value);
      } catch {
        return false;
      }
    });
  });
}

/** 只在本轮独立成功的来源上重建部分报告。失败方、旧正文和工具附言均不能授权正文。 */
export function partialDelivery(
  turn: ProjectedMessage[],
  error: {
    selections: HistorySelections;
    verified: ReadonlyMap<string, { result_id: string } | undefined>;
  },
) {
  const runs = new Map<string, Record<string, unknown>>();
  const calculations: InquiryCalculation[] = [];
  const operations = new Set<string>();
  for (const item of turn) {
    const receipt = item.role === "tool" && object(item.details);
    if (!receipt || receipt.result_reused) continue;
    for (const id of [
      receipt.execution_turn_id,
      receipt.scope_id,
      object(receipt.inquiry_target_snapshot)?.operationId,
    ])
      if (typeof id === "string") operations.add(id);
  }
  if (operations.size > 1) return;
  for (const message of turn) {
    if (message.role !== "tool" || message.is_error) continue;
    const d = object(message.details);
    if (!d) continue;
    const selected = error.selections.get(d);
    if (!selected) continue;
    if (message.tool === "analysis_calculate" && isInquiryCalculation(d)) calculations.push(d);
    for (const run of selected.runs) {
      if (typeof run.run_ref !== "string" || !run.run_ref) continue;
      if (runs.has(run.run_ref)) return;
      runs.set(run.run_ref, run);
    }
    if (
      selected.failed ||
      !selected.tasks.size ||
      !["analysis_answer", "analysis_partial_present"].includes(message.tool) ||
      d.kind !== "business_report" ||
      d.answer_policy !== "verified_report_v1" ||
      d.partial_analysis !== true ||
      !strings(d.run_refs) ||
      !d.run_refs.length ||
      !Array.isArray(d.tasks) ||
      !strings(d.org_codes) ||
      !object(d.report)
    )
      continue;
    const owners = new Map<string, Record<string, unknown>>(),
      scope = new Set<string>();
    const atoms = new Map<string, Record<string, unknown>>();
    for (const ref of d.run_refs) {
      const run = runs.get(ref);
      if (
        !run ||
        !strings(run.org_codes) ||
        !Array.isArray(run.tasks) ||
        (run.execution_turn_id &&
          d.execution_turn_id &&
          run.execution_turn_id !== d.execution_turn_id) ||
        (run.conversation_id && d.conversation_id && run.conversation_id !== d.conversation_id)
      )
        return;
      if (
        !run.result_reused &&
        [run.execution_turn_id, run.scope_id].some(
          (id) => typeof id === "string" && operations.size && !operations.has(id),
        )
      )
        return;
      for (const code of run.org_codes) scope.add(code);
      for (const value of Array.isArray(run.evidence_items) ? run.evidence_items : []) {
        const atom = object(value);
        if (!atom || typeof atom.ref !== "string" || atoms.has(atom.ref)) return;
        atoms.set(atom.ref, atom);
      }
      for (const item of run.tasks) {
        const task = object(item);
        if (task?.status !== "succeeded" || typeof task.task_id !== "string") return;
        const verified = error.verified.get(task.task_id);
        if (!verified || (task.result_id && task.result_id !== verified.result_id)) return;
        owners.set(task.task_id, task);
      }
    }
    if (
      d.org_codes.some((code) => !scope.has(code)) ||
      d.tasks.length !== owners.size ||
      d.tasks.some((item) => {
        const task = object(item);
        return (
          task?.status !== "succeeded" ||
          typeof task.task_id !== "string" ||
          !isDeepStrictEqual(task.request, owners.get(task.task_id)?.request) ||
          !owners.delete(task.task_id) ||
          (task.result_id && task.result_id !== error.verified.get(task.task_id)?.result_id)
        );
      })
    )
      return;
    // 计算结果只能由这些已核实的事实推导，不能跨报告借用同名计算。
    const included = new Set(d.run_refs);
    for (const calculation of calculations) {
      if (!calculation.run_refs.length || !calculation.run_refs.every((ref) => included.has(ref)))
        continue;
      const inputs = [
        calculation.inputs.current,
        calculation.inputs.base,
        calculation.inputs.check,
      ].filter((value): value is Record<string, unknown> => !!value);
      if (
        inputs.length !== Object.keys(calculation.inputs).length ||
        calculation.calculation_ref.task_id !== inputs.map((input) => input.task_id).sort()[0] ||
        !inputs.every((input) => {
          const atom = typeof input.ref === "string" && atoms.get(input.ref);
          return (
            atom &&
            atom.type === "fact" &&
            typeof input.fact_id === "string" &&
            typeof input.task_id === "string" &&
            input.fact_id.startsWith("fact:" + input.task_id + ":") &&
            ["fact_id", "value", "unit", "metric_code", "org_code", "date", "display"].every(
              (key) => atom[key] === input[key],
            )
          );
        })
      )
        continue;
      for (const item of calculation.evidence_items) {
        const id = calculation.calculation_ref.calculation_id;
        if (
          atoms.has(item.ref) ||
          object(item)?.calculation_id !== id ||
          item.ref !== "calculation." + id + "." + item.name ||
          !isDeepStrictEqual(
            item.input_refs,
            inputs.map((input) => input.ref),
          ) ||
          !isDeepStrictEqual(
            object(item)?.input_fact_refs,
            inputs.map((input) => input.fact_id),
          ) ||
          !matchesCalculation(
            item.name,
            item.formula,
            inputs.map((input) => String(input.value)),
            item.value,
          )
        )
          return;
        atoms.set(item.ref, item);
      }
    }
    if (!partialReportOwned(d, atoms, scope)) return;
    const text = receiptDelivery({
      role: "toolResult",
      toolName: message.tool,
      isError: false,
      details: d,
    });
    if (!text) continue;
    const report = object(d.report);
    const details = { ...d };
    delete details.value_presentations;
    if (Array.isArray(d.rows))
      details.rows = d.rows.map((row) => {
        const checked = { ...object(row) };
        delete checked.value_presentation;
        return checked;
      });
    if (!report || !Array.isArray(report.charts) || !report.charts.length)
      return { message, text, details };
    // 混合失败的旧图不作为数据来源。只按原选点和已核实的取值重建，无法重建的图不影响正文。
    const sources = d.run_refs.map((id, i) => ({
      ref: "e" + (i + 1),
      evidence: runs.get(id) ?? {},
    }));
    const charts = report.charts.flatMap((value) => {
      const chart = object(value);
      const type = chart?.type;
      if (
        !chart ||
        (type !== "line" && type !== "bar" && type !== "grouped_bar") ||
        !strings(chart.source_refs) ||
        !chart.source_refs.every((ref) => atoms.has(ref))
      )
        return [];
      return buildReportChart(sources, { type, evidence_refs: chart.source_refs }).charts;
    });
    return { message, text, details: { ...details, report: { ...report, charts } } };
  }
}
