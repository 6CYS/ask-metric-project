import type {AgentHarnessTool, AgentMessage} from "@earendil-works/pi-agent-core";
import type {AskMetricRequestContext} from "../requestContext.js";
import {BackendApiError} from "../backendClient.js";
import type {EvidenceReference} from "../answerEvidence.js";
import type {AnalysisEvidence} from "../analysis/tools.js";
import {analysisEvidenceAliases} from "../analysis/verifiedFindings.js";
import {buildReportChart, reportChartSchema, reportChartTopic, reportChartCompositionSelections, type ReportChartSelection} from "../analysis/reportCharts.js";
import {formalDifferencePeriod} from "./comparisonConclusions.js";
import {currentTurnMessages} from "../tools/turnContract.js";

export interface InquiryChartSelection {
  kind: "inquiry_chart";
  status: "succeeded";
  selection: ReportChartSelection;
  source_refs: string[];
  run_refs: string[];
}

function readInquiryChart(message: AgentMessage): InquiryChartSelection | undefined {
  if (message.role !== "toolResult" || message.toolName !== "analysis_chart" || message.isError) return;
  const value = message.details as Partial<InquiryChartSelection> | undefined;
  if (value?.kind === "inquiry_chart" && value.status === "succeeded"
    && ["bar", "line", "pie", "grouped_bar"].includes(value.selection?.type ?? "")
    && Array.isArray(value.source_refs) && value.source_refs.length >= 2 && value.source_refs.length <= 24
    && value.source_refs.every(ref => typeof ref === "string" && !!ref)
    && Array.isArray(value.run_refs) && value.run_refs.length > 0 && value.run_refs.every(ref => typeof ref === "string" && !!ref)
    && Array.isArray(value.selection?.evidence_refs)
    && value.selection.evidence_refs.length === value.source_refs.length
    && value.selection.evidence_refs.every((ref, index) => ref === value.source_refs?.[index])) return value as InquiryChartSelection;
  return undefined;
}

/** 选择只在当前用户回合内生效；同一图的引用重排不重复占用报告位置。 */
export function inquiryCharts(messages: AgentMessage[]): InquiryChartSelection[] {
  const selected = new Map<string, InquiryChartSelection>();
  for (const message of currentTurnMessages(messages)) {
    const value = readInquiryChart(message);
    if (!value) continue;
    const key = JSON.stringify([value.selection.type, [...value.source_refs].sort()]);
    if (!selected.has(key)) selected.set(key, value);
  }
  return [...selected.values()];
}

function chartSource(value: object): value is AnalysisEvidence {
  return "kind" in value && value.kind === "analysis_evidence"
    && "status" in value && value.status === "succeeded"
    && "run_ref" in value && typeof value.run_ref === "string";
}

/** 单家机构同一基期的正式增减额可并列，不能据此假设它们组成总项。 */
function changeCharts(sources: Parameters<typeof buildReportChart>[0], refs: readonly string[], presentations: unknown) {
  const selected = new Set(refs);
  const groups = new Map<string, {basis: string; refs: string[]}>();
  for (const {evidence: source} of sources) {
    if (!chartSource(source) || source.inquiry_scope_role === "reference") continue;
    const metrics = new Map(source.metric_descriptors?.map(metric => [metric.code, metric]));
    for (const fact of source.evidence_items ?? []) {
      if (fact.type !== "fact" || !selected.has(fact.ref) || !fact.metric_code) continue;
      const metric = metrics.get(fact.metric_code);
      const basis = metric?.value_basis;
      if (!basis || !formalDifferencePeriod(basis) || !metric.unit || !["元", "万元", "亿元"].includes(metric.unit)) continue;
      const key = JSON.stringify([fact.org_code, fact.date, basis, metric.unit]);
      const group = groups.get(key) ?? {basis, refs: []};
      group.refs.push(fact.ref);
      groups.set(key, group);
    }
  }
  return [...groups.values()].flatMap(group => {
    if (group.refs.length < 2 || group.refs.length > 12) return [];
    const {charts} = buildReportChart(sources, {type: "bar", evidence_refs: group.refs}, refs, undefined, presentations);
    return charts.map(chart => ({...chart, title: group.basis + "变动额"}));
  });
}

/** 比较与趋势直接按事实维度成图；仅结构候选读取正式组成关系，不额外取数。 */
export async function buildInquiryChart(sources: Parameters<typeof buildReportChart>[0], selection: ReportChartSelection | undefined,
  request: AskMetricRequestContext, narrativeRefs?: readonly string[], signal?: AbortSignal, valuePresentations?: unknown) {
  signal?.throwIfAborted();
  const topics = new Map<string, Record<string, unknown> | undefined>();
  async function readTopic(id: string) {
    if (!topics.has(id)) {
      try {
        const topic = await request.backend.businessTopic(id, false, {signal});
        signal?.throwIfAborted();
        topics.set(id, topic);
      } catch (error) {
        if (signal?.aborted || error instanceof BackendApiError && [401, 403].includes(error.status)) throw error;
        topics.set(id, undefined);
      }
    }
    return topics.get(id);
  }
  if (selection?.type === "pie") {
    const id = reportChartTopic(sources, selection);
    const topic = id ? await readTopic(id) : undefined;
    if (id && !topic) return {charts: [], notice: "暂时无法读取组成关系，已保留查询结果，本次未生成饼图。"};
    return buildReportChart(sources, selection, narrativeRefs, topic);
  }
  const result = buildReportChart(sources, selection, narrativeRefs, undefined, valuePresentations);
  if (selection) return result;
  for (const candidate of reportChartCompositionSelections(sources, narrativeRefs)) {
    const topic = await readTopic(candidate.topic);
    if (!topic) continue;
    const composition = buildReportChart(sources, undefined,
      candidate.selection.evidence_refs, topic);
    result.charts.push(...composition.charts.filter(chart => chart.type === "pie"));
  }
  if (!result.charts.length && narrativeRefs?.length)
    result.charts.push(...changeCharts(sources, narrativeRefs, valuePresentations));
  return result;
}

/** 只保存引用选择；数值在最终报告鉴权成功后从所选来源重新生成。 */
export function createInquiryChartTool(): AgentHarnessTool<AskMetricRequestContext, typeof reportChartSchema> {
  return {name: "analysis_chart", label: "选择图表", parameters: reportChartSchema,
    description: "可选：从本轮已有结果选择柱图、分组柱图、折线图或结构饼图，随后正常撰写回答。分组柱图用于同日同口径的多指标、多机构完整对比。饼图需同日总量及完整分项的余额或数量，程序计算占比；不能把总量同时画成扇区。只引用真实数值原子，不取数、不提交手写图值。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      try {
        const sources = (await request.answerEvidence?.() ?? []).filter((item): item is EvidenceReference & {evidence: AnalysisEvidence} =>
          chartSource(item.evidence));
        const aliases = new Map(sources.flatMap(item => [...analysisEvidenceAliases(item.ref, item.evidence.evidence_items ?? [])]));
        const known = new Set(sources.flatMap(item => item.evidence.evidence_items?.map(atom => atom.ref) ?? []));
        const selection = {...input, evidence_refs: input.evidence_refs.map(ref => aliases.get(ref) ?? ref)};
        if (selection.evidence_refs.some(ref => !known.has(ref)))
          throw new BackendApiError(422, "图表包含不属于本轮成功来源的引用，请使用取数回执中的真实引用。", "ANALYSIS_CHART_REFERENCE");
        const generated = await buildInquiryChart(sources, selection, request, undefined, context.abortSignal);
        if (!generated.charts.length) throw new BackendApiError(422, generated.notice ?? "当前事实不足以绘制所选图表。", "ANALYSIS_CHART_SELECTION");
        const sourceRefs = [...new Set(generated.charts.flatMap(chart => chart.source_refs))];
        const runRefs = [...new Set(sources.filter(item => item.evidence.evidence_items?.some(atom => sourceRefs.includes(atom.ref)))
          .map(item => item.evidence.run_ref))];
        const details: InquiryChartSelection = {kind: "inquiry_chart", status: "succeeded",
          selection: {type: selection.type, evidence_refs: sourceRefs}, source_refs: sourceRefs, run_refs: runRefs};
        return {content: [{type: "text", text: "图表已准备，将在回答核验后展示。请继续撰写正文。"}], details};
      } catch (error) {
        if (context.abortSignal?.aborted || error instanceof BackendApiError && [401, 403].includes(error.status)) throw error;
        const invalid = error instanceof BackendApiError && error.status === 422;
        return {content: [{type: "text", text: error instanceof BackendApiError ? error.message : "暂未准备好图表，可以继续回答正文。"}],
          details: {kind: "inquiry_chart", status: invalid ? "ARGUMENT_ERROR" : "error", retryable: invalid,
            ...(error instanceof BackendApiError && error.code ? {error_code: error.code} : {})}};
      }
    }};
}
