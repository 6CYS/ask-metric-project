import type { AnswerPreviewForm, AnswerStreamPreview } from "../answerStream.js";
import { selectReportSources } from "../analysis/reportSources.js";
import { emptyCurrentRun, inquiryBatchGaps, inquirySourceGaps, markPartialAnalysisReport } from "../tools/partialAnalysis.js";
import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentHarnessTool, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AskMetricRequestContext } from "../requestContext.js";
import { BackendApiError } from "../backendClient.js";
import { isCurrentAnalysisEvidence, type EvidenceReference } from "../answerEvidence.js";
import type { AnalysisEvidence } from "../analysis/tools.js";
import {
  narrativeEvidenceRefs,
  normalizeReportNarrative,
  parseNarrativeReference,
  NarrativeReferenceError,
  verifiedNarrativeRefs,
} from "../analysis/narrative.js";
import {
  analysisEvidenceAliases,
  expandFindingRefs,
  findingDependencies,
} from "../analysis/verifiedFindings.js";
import {
  presentReportCharts,
  reportChartHasNarrativeEvidence,
  reportChartSchema,
  type BusinessReportChart,
} from "../analysis/reportCharts.js";
import { layoutReportCharts } from "../analysis/reportChartLayout.js";
import { buildInquiryChart, inquiryCharts } from "./chartTool.js";
import { currentTurnMessages } from "../tools/turnContract.js";
import { isInquiryCalculation, type InquiryCalculation } from "./calculationTool.js";
import type { TimeAlternative } from "../business-context/types.js";
import { currentInquiryAnswerIntent, currentInquiryTarget, inquirySourceContext, inquiryTargetCoverage, readInquiryTargetSnapshot } from "./target.js";
import { commonDateGapRefs } from "./view.js";
import { compileReportBody, selectedReportPlan, structuredReportSchema } from "./reportFormat.js";

const lineageChartSchema = Type.Object({
  type: Type.Literal("lineage"),
  evidence_refs: Type.Array(Type.String({minLength: 1, maxLength: 200}), {
    minItems: 1, maxItems: 1,
    description: "归因下钻图，只选择正文中主指标的一个正式增减金额事实，如 e1.v2。",
  }),
}, {additionalProperties: false});

const parameters = Type.Object(
  {
    document_kind: Type.Optional(Type.Literal("report", {
      description: "用户要求专题报告且不采用固定方案时设置。正文用body，归因报告用diagnosis；首行写# 加纯文本标题，空行后填写报告内容并引用真实依据。",
    })),
    diagnosis: Type.Optional(Type.String({
      minLength: 1, maxLength: 24000,
      description: "用户要求说明变化的原因或贡献时，在此填写归因分析正文。引用格式同 body，指出已证实的同期间线索与仍缺少的依据。普通取值和比较用 body，按方案编制报告用 report。",
    })),
    body: Type.Optional(
      Type.String({
        minLength: 1,
        // 旧正文传输边界保持兼容；模板附表另有独立预算。
        maxLength: 24000,
        description:
          "自然回答原问题。数值用受控引用：{{e1.v1|format=money}}金额（新查询原值默认元，正文统一转换为万元，最多2位），{{e1.v1|format=count|unit=户}}计数（支持个户人笔家张台次天），{{e1.v1|format=ranking}}名次，{{e1.v1|format=ratio}}比例，{{e1.v1|format=number}}其他或平均值。金额与已确认比例由服务端统一展示；完整原值通过数据明细核验。原始金额单位明确待确认时说明限制。同指标格式一致；引用已含完整单位和口径说明，不再加元/%/第/名；不添加“约”，正文及补充说明都沿用万元，不另写亿元、万亿元等换算数值。比例由来源编码确定：percent最多2位，ratio乘100最多2位，已确认比例绝对差用百分点；未知编码注明待确认且不加%；工具增幅按已确认百分数最多2位。旧数据库单位不使用，不能从大小猜源单位。格式化保留源精度，不代替业务计算。只问升降时用正式比较事实{{e1.v1|direction}}说明方向；要幅度时用{{e1.v1|change}}生成完整方向和幅度，或用{{e1.v1|signed}}展示有符号值；可与format组合。{{e1.v1|format=money|cite}}关联已写明且与确定展示一致的数值；优先占位符。排名计数用{{e1.j1|higher_count}}、{{e1.j1|lower_count}}、{{e1.j1|equal_count}}（相同值家数含该机构）；直接引用已核验筛选结论{{e1.j1}}。机构、指标、日期按引用归属表述。按本轮问题自由组织；缺口影响结论时如实说明，口径未确认的比例暂不用于分析。",
      }),
    ),
    report: Type.Optional(structuredReportSchema),
    chart: Type.Optional(reportChartSchema),
    charts: Type.Optional(
      Type.Array(Type.Union([...reportChartSchema.anyOf, lineageChartSchema]), {
        maxItems: 12,
        description:
          "选择本次回答的图。归因或明确下钻时可选一张 lineage，常规比较按需选柱图等。只要文字或表格时传 []，所有图均关闭。省略时按正文自动配常规图。与旧 chart 参数二选一。",
      }),
    ),
  },
  { additionalProperties: false },
);

type Source = EvidenceReference & {
  evidence: AnalysisEvidence & { time_variants?: TimeAlternative[] };
};

/** 把本轮查询已接纳的追问坐标绑定到同一轮已取到的正式差额。 */
function attributionParentRefs(messages: readonly AgentMessage[], sources: Source[], operationId: string) {
  const currentFacts = sources.filter(({evidence}) =>
    isCurrentAnalysisEvidence(evidence, operationId) && evidence.inquiry_scope_role !== "reference",
  ).flatMap(({evidence}) => evidence.evidence_items ?? []);
  const refs = new Set<string>();
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult" || message.isError || message.toolName !== "metric_query") continue;
    const receipt = message.details as {inquiry_target_snapshot?: unknown; inquiry_attribution_anchors?: unknown} | undefined;
    if (readInquiryTargetSnapshot(receipt?.inquiry_target_snapshot)?.operationId !== operationId ||
        !Array.isArray(receipt?.inquiry_attribution_anchors)) continue;
    for (const coordinate of receipt.inquiry_attribution_anchors) {
      if (!coordinate || typeof coordinate.metric_code !== "string" ||
          typeof coordinate.org_code !== "string" || typeof coordinate.date !== "string") continue;
      const fact = currentFacts.find(atom => atom.type === "fact" && atom.value != null &&
        atom.metric_code === coordinate.metric_code && atom.org_code === coordinate.org_code && atom.date === coordinate.date);
      if (fact) refs.add(fact.ref);
    }
  }
  return [...refs];
}

function commonGapForDraft(main: Source, sources: Source[], excludedRefs: string[], targetRef: string) {
  const {evidence} = main;
  const gapByRequirement = commonDateGapRefs({...evidence});
  const gaps = new Set(gapByRequirement.values());
  if (!gaps.size || gapByRequirement.size !== evidence.requirement_dispositions?.length ||
      !evidence.plan?.requirements.length || !evidence.plan.requirements.every(item => gapByRequirement.has(item.id)) ||
      !evidence.evidence_items?.every(atom => gaps.has(atom.ref))) return;
  const localFacts = new Set<string>();
  for (const source of sources) {
    if (source === main) continue;
    const receipt = inquirySourceContext(source.evidence);
    if (receipt.inquiry_scope_role || receipt.inquiry_target_snapshot?.ref !== targetRef) return;
    const atoms = source.evidence.evidence_items ?? [];
    const facts = new Set(atoms.filter(atom => atom.type === "fact" && atom.value != null && atom.value !== "").map(atom => atom.ref));
    for (const ref of facts) localFacts.add(ref);
    for (const [alias, ref] of analysisEvidenceAliases(source.ref, atoms)) if (facts.has(ref)) localFacts.add(alias);
  }
  if (excludedRefs.every(ref => localFacts.has(ref))) return [...gaps];
}

function currentTimeAlternatives(
  sources: Source[],
  request: AskMetricRequestContext,
): TimeAlternative[] {
  if (request.timeOverride) return [];
  const choices = sources
    .filter(({ evidence }) => isCurrentAnalysisEvidence(evidence, request.operationId))
    .map(({ evidence }) => evidence.time_variants ?? []);
  const first = choices[0] ?? [];
  // 页面切换作用于整个问题；多个查询的备选期间不一致时，不把局部备选当成全局条件。
  return choices.every((choice) => JSON.stringify(choice) === JSON.stringify(first)) ? first : [];
}

function availabilityRequests(messages: AgentMessage[], sources: Source[]) {
  const requests = currentTurnMessages(messages).flatMap((message) => {
    if (
      message.role !== "toolResult" ||
      message.isError ||
      message.toolName !== "metric_availability"
    )
      return [];
    const receipt = message.details as
      | {
          kind?: string;
          status?: string;
          request?: {
            dimension?: string;
            metric_codes?: string[];
            org_codes?: string[];
            start?: string;
            end?: string;
          };
        }
      | undefined;
    const spec = receipt?.request;
    const metrics = spec?.metric_codes,
      orgs = spec?.org_codes;
    if (
      receipt?.kind !== "data_availability" ||
      receipt.status !== "succeeded" ||
      spec?.dimension !== "dates" ||
      Boolean(spec.start) !== Boolean(spec.end) ||
      !metrics?.length ||
      !orgs?.length
    )
      return [];
    return sources.some(
      ({ evidence }) =>
        metrics.every((code) =>
          evidence.metric_descriptors?.some((metric) => metric.code === code),
        ) && orgs.every((code) => evidence.org_codes.includes(code)),
    )
      ? [spec]
      : [];
  });
  // 仅传真实工具请求；日期是否可用仍由后端按当前权限重新查询。
  return [...new Map(requests.map((spec) => [JSON.stringify(spec), spec])).values()].slice(-3);
}

/** 将本轮可信来源和正文交给后端校验；重试与恢复时机由 inquiry runtime 决定。 */
export function createInquiryReportTool(): AgentHarnessTool<
  AskMetricRequestContext,
  typeof parameters
> {
  return {
    name: "analysis_answer",
    label: "回答业务问题",
    parameters,
    description:
      "完成必要调查后依据真实结果交付自然正文。本轮topic_execution.report_plan带report_layout时，使用report：plan_id填该方案id；overview挑选能共同说明经营状况的关键变化，每项附对应{{ref}}；各章text用{{ref}}选择经营事实或已核验判断。sections按方案顺序提交section_id和text；后续可采取的行动可放在该节recommendations。方案的经营建议章节可直接用text写核查方法。事实表由系统生成。普通取值或比较用body，要求解释原因或贡献用diagnosis，按方案出报告用report；只提交其中一种正文。可用charts同时选择多张有助理解的图，或省略以按章节自动配图。来源自动采用本轮成功查询或已鉴权读取的结果；历史结果须先analysis_read。校验错误按所指问题修正，已有数据不重复查询，确实缺少依据时可定向补查。图表只引用现有结果，不提交手写数值。",
    prepareArguments: (args) => {
      if (!args || typeof args !== "object" || Array.isArray(args))
        throw new Error("回答参数必须是对象。");
      // 兼容升级前尚未执行的调用；来源不再由模型重复筛选，其余参数仍交给原 schema 校验。
      const input = { ...(args as Record<string, unknown>) };
      delete input.evidence_refs;
      if ("lineage_ref" in input) {
        // 旧请求的空数组也表示只要文字。新版显式选图优先于旧的独立引用。
        if (typeof input.lineage_ref === "string" && input.charts === undefined) {
          const lineage = {type: "lineage", evidence_refs: [input.lineage_ref]};
          input.charts = input.chart === undefined ? [lineage] : [input.chart, lineage];
          delete input.chart;
        }
        delete input.lineage_ref;
      }
      const presentation = input.presentation;
      if (presentation && typeof presentation === "object" && "profile" in presentation
          && presentation.profile === "diagnostic" && typeof input.body === "string"
          && input.diagnosis === undefined && input.report === undefined) {
        input.diagnosis = input.body;
        delete input.body;
        delete input.presentation;
      }
      return input;
    },
    execute: (_id, input, _update, request, _invocation, context) =>
      executeInquiryReport(input, request, context.abortSignal),
  };
}

/** 业务正文保留已核验内容，只遮盖用户明确要求逐字复述的带引号原文。 */
function omitRequestedLiteral(body: string, request: AskMetricRequestContext, sources: Source[]): string {
  const quoted = /[“‘「『"']([^”’」』"'\r\n]+)[”’」』"']/gu;
  const requested = [...request.originalMessage.matchAll(quoted)].flatMap(match => {
    const prefix = request.originalMessage.slice(0, match.index).trimEnd();
    const literal = match[1]?.trim();
    return literal && /(?:复述|原样输出|逐字输出)[\s:：]*$/u.test(prefix) ? [literal] : [];
  });
  if (!requested.length) return body;

  // 正式指标或机构标签仍按查询证据显示。去掉复述片段不会改变引用、权限或取数结果。
  const protectedLabels = new Set(sources.flatMap(({evidence}) => [
    ...(evidence.metric_descriptors ?? []).map(metric => metric.name),
    ...(evidence.evidence_items ?? []).flatMap(item =>
      "org_name" in item && typeof item.org_name === "string" ? [item.org_name] : []),
  ]));
  for (const literal of new Set(requested)) {
    if (literal.length < 4 || [...protectedLabels].some(label => label?.includes(literal))) continue;
    body = body.split(/(\{\{[^{}]+\}\})/gu).map((chunk, index) =>
      index % 2 === 0 ? chunk.replaceAll(literal, "〔无关引文已省略〕") : chunk
    ).join("");
  }
  return body;
}


function reportHeading(markdown: string): string | undefined {
  return /^# [ \t]*([^\s][^\r\n]*)\r?\n(?=\s*\S)/u.exec(markdown)?.[1]?.trim();
}

/** 正式交付和预览共享来源、引用及计算身份转换，数值仍由后端统一核验。 */
async function prepareInquiryReport(
  input: Static<typeof parameters>,
  request: AskMetricRequestContext,
  options: { fallback?: boolean; preview?: boolean; compiledReport?: boolean; emptyDraftRun?: string | undefined } = {},
) {
  const { fallback = false, preview = false } = options;
  if (input.diagnosis !== undefined && input.report !== undefined)
    throw new NarrativeReferenceError("普通正文、归因分析和方案报告只提交一种。");
  const topicalReport = input.document_kind === "report" && !input.report;
  if (!input.diagnosis?.trim() && !input.body?.trim() && !input.report)
    throw new BackendApiError(422, "请提交完整回答正文。", "ANALYSIS_REPORT_SUMMARY");
  if (input.chart && input.charts !== undefined)
    throw new BackendApiError(
      422,
      "请使用charts或兼容的chart参数之一提交图表。",
      "ANALYSIS_REPORT_FORMAT",
    );
  const turnEvidence = (await request.answerEvidence?.()) ?? [];
  const needsTargetCoverage = Boolean(request.inquiryTargetContext && !request.inquiryAdmission);
  const previewNeedsPlan = preview && !topicalReport && !options.compiledReport && turnEvidence.some(({evidence}) =>
    evidence.kind === "analysis_evidence" && "topic_execution" in evidence);
  const messages = !preview || previewNeedsPlan || needsTargetCoverage || topicalReport
    ? ((await request.turnMessages?.()) ?? []) : [];
  const target = needsTargetCoverage ? currentInquiryTarget(messages, request.operationId) : undefined;
  const {attributionRequest, chartPreference} = currentInquiryAnswerIntent(messages, request.operationId);
  const overlappingBodies = input.diagnosis !== undefined && input.body !== undefined;
  if (overlappingBodies && (!target && !attributionRequest || topicalReport))
    throw new NarrativeReferenceError("普通正文、归因分析和方案报告只提交一种。");
  // 模型偶尔用两种正文重复回答。按本轮已接纳目标保留一份，仍由原证据链核验。
  const ordinaryBody = overlappingBodies && !attributionRequest ? input.body : input.diagnosis ?? input.body;
  const targetCoverage = target ? inquiryTargetCoverage(messages, target) : undefined;
  const commonRun = targetCoverage?.common_run_ref;
  const commonRefs = targetCoverage?.common_run_refs ?? (commonRun ? [commonRun] : undefined);
  const queried = turnEvidence.filter(
    (item): item is Source =>
      item.evidence.kind === "analysis_evidence" &&
      item.evidence.status === "succeeded" &&
      typeof (item.evidence as AnalysisEvidence).run_ref === "string",
  );
  const available = queried.filter(({evidence}) => !commonRefs || commonRefs.includes(evidence.run_ref) || evidence.inquiry_scope_role === "reference");
  if (!available.length)
    throw new BackendApiError(
      422,
      "本轮还没有成功查询或已鉴权读取的来源，请先取得所需数据。",
      "ANALYSIS_REPORT_EVIDENCE",
    );
  if (input.body !== undefined && input.report !== undefined)
    throw new NarrativeReferenceError("body与report只提交一种，避免丢失或重复正文。");
  const calculations = turnEvidence.filter(
    (item): item is EvidenceReference & { evidence: InquiryCalculation } =>
      isInquiryCalculation(item.evidence) &&
      item.evidence.execution_turn_id === request.operationId &&
      item.evidence.run_refs.every((ref) =>
        available.some((source) => source.evidence.run_ref === ref),
      ),
  );
  const sourcesWithCalculations = [...available, ...calculations];
  const reportPlan = topicalReport ? undefined : selectedReportPlan(messages, input.report?.plan_id);
  // 预览接收同一编译器已生成的累计正文，不再次附表。
  const draft = options.compiledReport
    ? (ordinaryBody ?? "")
    : compileReportBody(ordinaryBody === undefined ? input : {...input, body: ordinaryBody}, reportPlan, sourcesWithCalculations, !preview);
  const body = omitRequestedLiteral(draft, request, available);
  // 未查询的已知机构仍可补查；无法解析的机构只说明缺口，不要求重复取数。
  if (targetCoverage?.missing_queries.length && !fallback)
    throw new BackendApiError(
      422,
      target?.time.date_selection === "latest_common"
        ? "请在同一次查询中提交本目标的全部机构与指标，核实共同统计日。"
        : "主目标尚有机构或期间未完成查询，请按target_coverage补足缺少部分；已完成的查询不必重复。",
      "INQUIRY_TARGET_INCOMPLETE",
      targetCoverage,
    );
  const aliases = new Map(
    sourcesWithCalculations.flatMap((item) => [
      ...analysisEvidenceAliases(item.ref, item.evidence.evidence_items ?? []),
    ]),
  );
  const known = new Map(
    sourcesWithCalculations.flatMap(
      (item) => item.evidence.evidence_items?.map((atom) => [atom.ref, atom] as const) ?? [],
    ),
  );
  const rawRef = (ref: string) => aliases.get(ref) ?? ref;
  const narrative = normalizeReportNarrative({ body });
  if (topicalReport && !preview && !fallback && !reportHeading(narrative.summary))
    throw new NarrativeReferenceError("专题报告首行使用“# 标题”，换行后填写报告正文。");
  let refs = [...new Set(narrativeEvidenceRefs(narrative.summary).map(rawRef))];
  let unknownDraftRefs = refs.filter((ref) => !known.has(ref));
  const explicitSelections = chartPreference === "none"
    ? [] : input.charts ?? (input.chart ? [input.chart] : undefined);
  const lineageRefs = new Set(explicitSelections?.filter(selection => selection.type === "lineage")
    .flatMap(selection => selection.evidence_refs).map(rawRef));
  const prepared = explicitSelections !== undefined || preview ? [] : inquiryCharts(messages);
  const chartChoices =
    explicitSelections !== undefined
      ? explicitSelections.filter(selection => selection.type !== "lineage").map((selection) => ({
          selection: { ...selection, evidence_refs: selection.evidence_refs.map(rawRef) },
          run_refs: [] as string[],
        }))
      : prepared;
  const selections = chartChoices.map((choice) => ({
    ...choice,
    available:
      choice.run_refs.every((ref) => available.some((item) => item.evidence.run_ref === ref)) &&
      choice.selection.evidence_refs.every((ref) => known.has(ref)),
  }));
  const emptyRun = available.length === 1 && !calculations.length
    ? emptyCurrentRun(available[0]!.evidence, request.operationId) : undefined;
  const batchGaps = inquiryBatchGaps(messages, request.operationId);
  if (unknownDraftRefs.length && commonRun && commonRun === emptyRun && targetCoverage?.complete &&
      !preview && !fallback && !reportPlan && !input.report && !topicalReport && !chartChoices.length &&
      !batchGaps.length && !inquirySourceGaps(available).length) {
    const gaps = commonGapForDraft(available[0]!, queried, unknownDraftRefs, targetCoverage.target_ref);
    if (gaps) {
      // 局部补查的数值不能跨日作答；只把完整主目标的正式缺口交给原报告验证。
      narrative.summary = gaps.map(ref => `{{${ref}}}`).join("\n");
      refs = gaps;
      unknownDraftRefs = [];
    }
  }
  if (unknownDraftRefs.length) {
    const allUnknown = unknownDraftRefs.length === refs.length;
    if (!fallback || (allUnknown && (!emptyRun || emptyRun !== options.emptyDraftRun))) {
      const commonSource = commonRun && available.find(item => item.evidence.run_ref === commonRun);
      throw new BackendApiError(
        422,
        commonSource
          ? `正文引用超出了可用来源。最近共同统计日请引用整组查询 ${commonSource.ref} 中的同日事实或已核实的缺口；各自日期的数值不能用于同日回答。`
          : "正文或图表包含不属于本轮成功来源的原子，请使用回执中的真实引用。",
        "ANALYSIS_REPORT_REFERENCE",
        {
          reason: !allUnknown || (!fallback && emptyRun) ? "unknown_draft_reference" : "no_verified_draft_reference",
          ...(!fallback && allUnknown && emptyRun ? {empty_draft_run_ref: emptyRun} : {}),
        },
      );
    }
  }
  // 无效选图只影响自身；有效图独有的来源仍必须进入最终后端鉴权。
  // 全部已读取来源只有缺数原子时，可直接说明缺数；不能因此自动带入旧金额。
  const gapRefs =
    !refs.length &&
    available.every(
      ({ evidence }) =>
        evidence.evidence_items?.length &&
        evidence.evidence_items.every((atom) => atom.type === "gap"),
    )
      ? available.flatMap(({ evidence }) => evidence.evidence_items?.map((atom) => atom.ref) ?? [])
      : [];
  const focusRefs = [
    ...new Set([
      ...refs.filter((ref) => known.has(ref)),
      ...gapRefs,
      ...selections
        .filter((choice) => choice.available)
        .flatMap((choice) => choice.selection.evidence_refs),
    ]),
  ];
  const referenced = new Set(focusRefs);
  const selectedCalculations = calculations.filter((item) =>
    item.evidence.evidence_items.some((atom) => referenced.has(atom.ref)),
  );
  selectedCalculations.forEach((item) =>
    item.evidence.evidence_items.forEach((atom) => {
      if (referenced.has(atom.ref)) atom.input_refs.forEach((ref) => referenced.add(ref));
    }),
  );
  const {
    sources: usable,
    runRefs,
    contextRunRefs: contextRefs,
  } = selectReportSources(available, request.operationId, referenced);
  const historical = usable.filter((item) => contextRefs.includes(item.evidence.run_ref));
  const reuseOnly = historical.length === usable.length;
  if (!refs.length && ((topicalReport && !fallback) || (reuseOnly && !gapRefs.length) || (preview && !options.compiledReport)))
    throw new BackendApiError(
      422,
      "请用正文中的真实引用明确本次关注的指标；数字使用{{e1.v1}}，已写数值紧随{{e1.v1|cite}}关联依据。",
      "ANALYSIS_REPORT_REFERENCE",
      { reason: "missing_body_reference" },
    );
  const factBindings: Array<{
    ref: string;
    org_code: string;
    metric_code: string;
    date: string;
  }> = [];
  const valueFormats: Array<{ref: string; kind: string; unit?: string}> = [];
  const fallbackTokens = new Set<string>();
  let hasDirection = false;
  let hasCitation = false;
  let usesAnalysisModifier = false;
  const summary = narrative.summary.replace(/\{\{([^{}]+)\}\}/gu, (_full, value: string) => {
    const { ref, citation, binding, format, comparison } = parseNarrativeReference(value);
    // change 只展示正式差额的方向和幅度，原子、取数方法和格式仍按来源核验。
    if (comparison && comparison !== "signed" && comparison !== "change") usesAnalysisModifier = true;
    const canonicalRef = rawRef(ref);
    if (binding) factBindings.push({ ...binding, ref: canonicalRef });
    if (format && !valueFormats.some(item => item.ref === canonicalRef
      && item.kind === format.kind && item.unit === format.unit)) valueFormats.push({ref: canonicalRef, ...format});
    const modifier = citation ? "cite" : comparison;
    const token = `{{${canonicalRef}${modifier ? "|" + modifier : ""}}}`;
    if (fallback) {
      const atom = known.get(canonicalRef);
      if (!atom) return "〔引用不可核验〕";
      fallbackTokens.add(token);
      if (citation) hasCitation = true;
      if (comparison === "direction" || (!modifier && "judgment_kind" in atom &&
          (atom.judgment_kind === "comparison_direction" || atom.judgment_kind === "baseline_divergence")))
        hasDirection = true;
    }
    return token;
  });
  const directObservation = !input.report && !reportPlan && !usesAnalysisModifier
    && !unknownDraftRefs.length && !selectedCalculations.length && refs.every(ref => {
      const atom = known.get(ref);
      return atom?.type === "fact" && atom.value !== undefined && atom.value !== null;
    })
    && usable.every(({evidence}) => !("topic_execution" in evidence) && !evidence.plan?.inquiry
      && evidence.plan?.steps?.length && evidence.plan.steps.every(step => step.method === "observe"));

  type Metric = AnalysisEvidence["metric_descriptors"][number];
  const unconfirmedRatio = (metric: Metric) => !metric.source_value_encoding && (
    metric.quantity_kind === "ratio" || metric.analysis_hint?.comparison_role === "rate" || metric.value_basis?.endsWith("增幅")
  );
  const rawFacts = new Map<string, Metric>();
  for (const {evidence} of usable) {
    const metrics = new Map((evidence.metric_descriptors ?? []).map(metric => [metric.code, metric]));
    for (const atom of evidence.evidence_items ?? []) {
      if (atom.type !== "fact" || !referenced.has(atom.ref)) continue;
      const metric = metrics.get(atom.metric_code ?? "");
      const raw = metric && (atom.value_policy ?? metric.value_policy) === "source_raw_v1";
      if (raw) rawFacts.set(atom.ref, metric);
    }
  }
  if (directObservation) {
    const formatted = new Set(valueFormats.map(format => format.ref));
    // 同一正式映射的余额和差额共用已经明确选定的金额格式，不从指标名称或数值猜测单位。
    const moneyMetrics = new Set(valueFormats.filter(format => format.kind === "money").flatMap(format => {
      const hint = rawFacts.get(format.ref)?.analysis_hint;
      return hint?.topic && hint.metric_id && !hint.comparison ? [`${hint.topic}:${hint.metric_id}`] : [];
    }));
    for (const ref of refs) {
      const metric = rawFacts.get(ref);
      // 取值口径来自签发目录。未知编码的比例在普通引用与显式比例引用中使用同一展示。
      if (!metric || formatted.has(ref)) continue;
      if (unconfirmedRatio(metric)) valueFormats.push({ref, kind: "ratio"});
      else if (metric.analysis_hint?.comparison_role === "difference" && !metric.source_value_encoding &&
        moneyMetrics.has(`${metric.analysis_hint.topic}:${metric.analysis_hint.metric_id}`)) valueFormats.push({ref, kind: "money"});
    }
  }
  const formats = fallback ? valueFormats.filter(({kind, ref}) => rawFacts.has(ref)
    && (kind === "raw" || (kind === "ratio" && !rawFacts.get(ref)?.source_value_encoding))) : valueFormats;
  const diagnostic = !reportPlan && !options.compiledReport && (
    Boolean(attributionRequest) || input.diagnosis !== undefined && (!target || topicalReport)
  );
  const attributed = Boolean(attributionRequest) && diagnostic && !preview && !fallback && !topicalReport;
  const parentRefs = attributed ? attributionParentRefs(messages, usable, request.operationId) : [];
  const wantsLineage = !explicitSelections || lineageRefs.size > 0;
  // 正式主项来自追问所选结论，选图只决定展示哪个已核实的基期。空数组保留纯文字。
  const anchor = [...lineageRefs].find(ref => parentRefs.includes(ref)) ?? parentRefs[0];
  const legacyRef = lineageRefs.size === 1 ? [...lineageRefs][0] : undefined;
  const lineageRef = parentRefs.length ? (wantsLineage ? anchor : undefined) :
    attributed && legacyRef && refs.includes(legacyRef) &&
    usable.some(({evidence}) => evidence.inquiry_scope_role !== "reference" &&
      evidence.evidence_items?.some(atom => atom.ref === legacyRef && atom.type === "fact"))
    ? legacyRef : undefined;
  if (diagnostic && directObservation && !refs.length && !gapRefs.length)
    throw new BackendApiError(422, "请引用本轮已核验的观察值说明变化。", "ANALYSIS_REPORT_REFERENCE",
      {reason: "missing_body_reference"});
  // 混合调查中的个别原值或未知比例只限制该项的展示；其余已核验事实仍可组织自然分析。
  const rawOnly = refs.length > 0 && refs.every(ref => formats.some(format => format.ref === ref &&
    (format.kind === "raw" || format.kind === "ratio" && Boolean(rawFacts.get(ref)) && !rawFacts.get(ref)?.source_value_encoding)));
  const valueOnly = directObservation && (diagnostic || rawOnly);
  const availability = preview
    ? []
    : availabilityRequests(
        messages,
        usable.filter((item) => !contextRefs.includes(item.evidence.run_ref)),
      );
  const fallbackFocus: string[] = [];
  if (fallback && !reuseOnly) {
    const atoms = [
      ...usable.flatMap(({ evidence }) => evidence.evidence_items ?? []),
      ...selectedCalculations.flatMap(({ evidence }) => evidence.evidence_items),
    ];
    const dependencies = findingDependencies(atoms);
    let selected: Set<string>;
    try {
      selected = new Set(expandFindingRefs([...referenced], dependencies));
    } catch {
      throw new BackendApiError(
        422,
        "已选历史事实的依据链不完整，请核对真实来源。",
        "ANALYSIS_REPORT_REFERENCE",
      );
    }
    const historyAtoms = new Map(
      historical.flatMap(({ evidence }) =>
        (evidence.evidence_items ?? []).map((atom) => [atom.ref, atom] as const),
      ),
    );
    // 判断保留原引用，由后端展开完整依据；旧计算仅有 fact_id 时仍需转为父事实。
    const judgments = [...referenced]
      .flatMap((ref) => {
        if (!historyAtoms.get(ref)?.judgment_kind) return [];
        const complete = expandFindingRefs([ref], dependencies);
        if (!complete.every((parent) => historyAtoms.has(parent))) return [];
        const original = expandFindingRefs([ref], historyAtoms);
        return original.length === complete.length &&
          original.every((parent) => complete.includes(parent))
          ? [{ ref, references: original }]
          : [];
      })
      .sort((left, right) => right.references.length - left.references.length);
    const covered = new Set<string>();
    // 恢复必须保留具体运算；同一计算回执的其他结果不随计算身份自动入选。
    for (const atom of selectedCalculations.flatMap(({ evidence }) => evidence.evidence_items)) {
      if (!referenced.has(atom.ref)) continue;
      fallbackFocus.push(atom.ref);
      expandFindingRefs([atom.ref], dependencies).forEach((ref) => covered.add(ref));
    }
    for (const judgment of judgments) {
      if (covered.has(judgment.ref)) continue;
      fallbackFocus.push(judgment.ref);
      judgment.references.forEach((ref) => covered.add(ref));
    }
    // 只补未被所选判断覆盖的历史事实，不从单条事实反向选择更宽的判断。
    fallbackFocus.push(
      ...[...historyAtoms.values()]
        .filter((atom) => atom.type === "fact" && selected.has(atom.ref) && !covered.has(atom.ref))
        .map((atom) => atom.ref),
    );
    // 当前查询与历史采用相同的显式选择；恢复不因取数集合较宽而扩展回答。
    fallbackFocus.push(
      ...[...referenced].filter((ref) => !historyAtoms.has(ref) && !covered.has(ref)),
    );
  }
  const sourceGaps = inquirySourceGaps(usable);
  const unresolved = target?.organizations.unresolved_names;
  const hasScopeNotice = usable.some(({evidence}) => Boolean((evidence as {unresolved_org_notice?: string}).unresolved_org_notice));
  const planningGaps = [
    ...batchGaps, ...sourceGaps,
    ...(fallback && target?.time.date_selection === "latest_common" && !commonRefs
      ? ["尚未在同一次查询中核实全部指标和机构的共同统计日，单项结果只能按各自的实际日期参考。"] : []),
    ...(!hasScopeNotice && unresolved?.length ? [`${unresolved.join("、")}的机构身份或权限尚无法确认，本轮仅查询已确认机构。`] : []),
    ...(request.businessSkillUnavailable ? [
      "业务 Skill 暂不可用，已按正式指标和查询证据作答，依赖该方法的结论待核对。",
    ] : []),
    ...(unknownDraftRefs.length ? [
      "原回答中有依据无法核验，已省略对应内容，仅展示可核验的数据。",
    ] : []),
  ];
  // 服务端重读不可变运行并校验权限、来源、范围、数字、单位和日期。
  const payload = {
    run_refs: runRefs,
    context_run_refs: contextRefs,
    focus_refs: reuseOnly ? focusRefs : fallbackFocus,
    ...(parentRefs.length ? {attribution_refs: parentRefs} : {}),
    ...(lineageRef ? {lineage_ref: lineageRef} : {}),
    // 旧 cite 可紧随手写金额。保留邻接关系供后端复核，恢复正文只从签发事实重建。
    summary: !fallback || hasCitation ? summary : hasDirection ? [...fallbackTokens].join("\n") : "",
    fact_bindings: factBindings,
    explicit_comparison_values: true,
    ...(valueOnly ? {value_refs: refs} : {}),
    ...(diagnostic || topicalReport ? {presentation: {
      ...(diagnostic ? {profile: "diagnostic" as const} : {}),
      ...(topicalReport ? {document_kind: "report" as const} : {}),
    }} : {}),
    ...(formats.length ? {value_formats: formats} : {}),
    sections: narrative.sections,
    ...(selectedCalculations.length
      ? {
          calculation_refs: [
            ...new Map(
              selectedCalculations.map((item) => [
                item.evidence.calculation_ref.calculation_id,
                item.evidence.calculation_ref,
              ]),
            ).values(),
          ],
        }
      : {}),
    ...(availability.length ? { availability_requests: availability } : {}),
    ...(planningGaps.length ? { planning_gaps: planningGaps } : {}),
  };
  return {
    payload,
    refs: refs.filter((ref) => known.has(ref)),
    usable,
    // 计算结果随身份提交后端核验，但没有绘图维度；自动选图仅忽略这些结果引用，保留父事实。
    calculationAtomRefs: new Set(
      selectedCalculations.flatMap(({ evidence }) =>
        evidence.evidence_items.map((atom) => atom.ref),
      ),
    ),
    selections,
    automaticCharts: !lineageRef && explicitSelections === undefined && !prepared.length,
    runRefs,
    targetCoverage,
    reportPlan: reportPlan ?? null,
  };
}

type PreviewBodyEvidence = { paragraph: number; evidence_refs: string[]; chart_refs?: unknown };

/** 流式参数未闭合时只编译已形成的字段，仍由原预览接口核验引用与权限。 */
export async function compileInquiryReportDraft(
  input: Record<string, unknown>,
  request: AskMetricRequestContext,
  ended: boolean,
): Promise<string | undefined> {
  if (input.report === undefined) return typeof input.body === "string" ? input.body : undefined;
  const [messages, evidence] = await Promise.all([
    request.turnMessages?.() ?? [],
    request.answerEvidence?.() ?? [],
  ]);
  const report =
    input.report && typeof input.report === "object"
      ? (input.report as Record<string, unknown>)
      : {};
  if (typeof report.plan_id !== "string") return;
  const plan = selectedReportPlan(messages, report.plan_id);
  // 完整回执尚未进入上下文时等待，不将未完成参数降级为业务正文。
  if (!plan) return;
  return compileReportBody({ report: input.report }, plan, evidence, ended);
}

/** 旧后端可只返回文字；仅接受与本次渲染段落一一对应的来源映射。 */
function previewBodyEvidence(value: unknown, text: string): PreviewBodyEvidence[] | undefined {
  const count = text.split(/\n\s*\n/u).filter((part) => part.trim()).length;
  if (!Array.isArray(value) || value.length !== count) return;
  const entries: PreviewBodyEvidence[] = [];
  for (const [index, item] of (value as unknown[]).entries()) {
    if (
      !item ||
      typeof item !== "object" ||
      !("paragraph" in item) ||
      item.paragraph !== index + 1 ||
      !("evidence_refs" in item) ||
      !Array.isArray(item.evidence_refs) ||
      !item.evidence_refs.every((ref: unknown): ref is string => typeof ref === "string" && !!ref)
    )
      return;
    entries.push({ paragraph: index + 1, evidence_refs: item.evidence_refs,
      ...("chart_refs" in item ? {chart_refs: item.chart_refs} : {}) });
  }
  return entries;
}

/** 每个观察流独立保存已核验前缀；后端仍逐次鉴权，正式报告不复用预览结果。 */
export function createInquiryReportPreview() {
  let previous:
    | {
        operationId: string;
        callSeq: number | undefined;
        backend: AskMetricRequestContext["backend"];
        context: string;
        summary: string;
        text: string;
        bodyEvidence: PreviewBodyEvidence[] | undefined;
        requiresFullSummary: boolean;
      }
    | undefined;
  return async (
    body: string,
    request: AskMetricRequestContext,
    signal?: AbortSignal,
    automaticCharts = true,
    form: AnswerPreviewForm = "body",
    planId?: string,
  ): Promise<AnswerStreamPreview | null | undefined> => {
    try {
      signal?.throwIfAborted();
      const input = {
        ...(form === "diagnosis" || form === "report_diagnosis" ? {diagnosis: body} : {body}),
        ...(form === "report_body" || form === "report_diagnosis" ? {document_kind: "report" as const} : {}),
      };
      const { payload, refs, usable, calculationAtomRefs, reportPlan } =
        await prepareInquiryReport(input, request, {
          preview: true, compiledReport: form === "report",
        });
      const { summary, ...sources } = payload;
      const context = JSON.stringify(sources);
      // 来源、历史焦点和计算依赖变化会影响前文核验，必须回到全文。
      const reusable =
        previous &&
        previous.operationId === request.operationId &&
        previous.callSeq === request.answerStream?.callSeq &&
        previous.backend === request.backend &&
        !previous.requiresFullSummary &&
        !payload.value_refs?.length &&
        previous.context === context &&
        summary.startsWith(previous.summary + "\n\n")
          ? previous
          : undefined;
      const delta = reusable ? summary.slice(reusable.summary.length + 2) : summary;
      signal?.throwIfAborted();
      const details = await request.backend.analysisReport(
        { ...payload, summary: delta, preview: true },
        { signal },
      );
      signal?.throwIfAborted();
      if (
        details.kind === "analysis_report_preview" &&
        details.status === "succeeded" &&
        typeof details.preview_text === "string" &&
        details.preview_text.trim()
      ) {
        const text = reusable
          ? reusable.text + "\n\n" + details.preview_text
          : details.preview_text;
        const deltaEvidence = previewBodyEvidence(details.body_evidence, details.preview_text);
        const bodyEvidence =
          deltaEvidence && (!reusable || reusable.bodyEvidence)
            ? [
                ...(reusable?.bodyEvidence ?? []),
                ...deltaEvidence.map((item) => ({
                  ...item,
                  paragraph: item.paragraph + (reusable?.bodyEvidence?.length ?? 0),
                })),
              ]
            : undefined;
        let result: AnswerStreamPreview = text;
        if (automaticCharts && bodyEvidence) {
          const report = { summary: text, body_evidence: bodyEvidence };
          // 已编译正文无需再次套用模板；最终预览的配图仍须对应编译时选中的本轮方案。
          const chartPlan = form === "report" && (!reportPlan || planId && reportPlan.id !== planId)
            ? selectedReportPlan(await request.turnMessages?.() ?? [], planId) ?? null : reportPlan;
          const generated = await buildInquiryChart(
            usable,
            undefined,
            request,
            (verifiedNarrativeRefs(report, refs, true) ?? []).filter(
              (ref) => !calculationAtomRefs.has(ref),
            ),
            signal,
            chartPlan,
            details.value_presentations,
          );
          result = { text, charts: layoutReportCharts(presentReportCharts(generated.charts, details.value_presentations), report, true) };
        } else if (automaticCharts && previous?.bodyEvidence) {
          // 映射中途不可用时明确撤下旧图，避免旧图继续附着于无法定位的新正文。
          result = { text, charts: [] };
        }
        signal?.throwIfAborted();
        previous = {
          operationId: request.operationId,
          callSeq: request.answerStream?.callSeq,
          backend: request.backend,
          context,
          summary,
          text,
          bodyEvidence,
          requiresFullSummary: details.requires_full_summary === true,
        };
        return result;
      }
      // 响应契约异常不是正文确定性错误，留给观察器按服务失败处理。
      throw new Error("Invalid report preview response");
    } catch (error) {
      if (signal?.aborted) throw error;
      if (
        error instanceof BackendApiError &&
        error.status === 422 &&
        error.code === "ANALYSIS_REPORT_REFERENCE" &&
        error.details !== null &&
        typeof error.details === "object" &&
        "reason" in error.details &&
        error.details.reason === "missing_body_reference"
      )
        // 首个完整段落可能尚未包含引用，允许后续段落补齐后继续核验。
        return null;
      if (
        error instanceof NarrativeReferenceError ||
        (error instanceof BackendApiError &&
          error.status === 422 &&
          [
            "ANALYSIS_REPORT_FORMAT",
            "ANALYSIS_REPORT_NUMBER",
            "ANALYSIS_REPORT_REFERENCE",
            "ANALYSIS_REPORT_SUMMARY",
            "ANALYSIS_REPORT_EVIDENCE",
            "INQUIRY_TARGET_INCOMPLETE",
          ].includes(error.code ?? ""))
      )
        return undefined;
      // 不吞掉鉴权、来源失效和临时故障，避免追加正文时重复触发同一错误。
      previous = undefined;
      throw error;
    }
  };
}

/** 事实恢复复用同一来源转换；fallback 只由内部运行模块传入，不属于模型参数。 */
export async function executeInquiryReport(
  input: Static<typeof parameters>,
  request: AskMetricRequestContext,
  signal?: AbortSignal,
  fallback = false,
  emptyDraftRun?: string,
) {
  try {
    const {
      payload,
      refs,
      usable,
      calculationAtomRefs,
      selections,
      automaticCharts,
      runRefs,
      targetCoverage,
      reportPlan,
    } = await prepareInquiryReport(input, request, { fallback, emptyDraftRun });
    let details = await request.backend.analysisReport(
      fallback
        ? { ...payload, sections: [], fact_bindings: [], fallback: true }
        : payload,
      { signal },
    );
    if (
      details.kind !== "business_report" ||
      details.status !== "succeeded" ||
      typeof details.public_answer !== "string" ||
      !details.public_answer.trim() ||
      !details.report ||
      typeof details.report !== "object" ||
      Array.isArray(details.report)
    )
      throw new Error("INVALID_ANALYSIS_REPORT");
    const verifiedRefs = verifiedNarrativeRefs(details.report, refs, automaticCharts) ?? [];
    const charts: BusinessReportChart[] = [];
    const chartNotices = new Set<string>();
    if (automaticCharts) {
      const generated = await buildInquiryChart(
        usable,
        undefined,
        request,
        verifiedRefs.filter((ref) => !calculationAtomRefs.has(ref)),
        signal,
        reportPlan,
        details.value_presentations,
      );
      charts.push(...generated.charts);
      if (generated.notice) chartNotices.add(generated.notice);
    } else {
      for (const choice of selections) {
        if (
          !choice.available ||
          !choice.run_refs.every((ref) => runRefs.includes(ref)) ||
          !reportChartHasNarrativeEvidence(usable, choice.selection, verifiedRefs)
        ) {
          chartNotices.add("所选图表与本次回答的数据范围或指标口径不一致，暂未展示。");
          continue;
        }
        const generated = await buildInquiryChart(
          usable,
          choice.selection,
          request,
          verifiedRefs,
          signal,
        );
        if (!generated.charts.length && choice.selection.type === "grouped_bar") {
          // 来源与正文关联已通过；只重排本次选中的真实点，不扩取正文其他指标或机构。
          const recovered = await buildInquiryChart(
            usable,
            undefined,
            request,
            choice.selection.evidence_refs,
            signal,
            reportPlan,
          );
          if (recovered.charts.length) {
            charts.push(...recovered.charts);
            chartNotices.add("分组图无法直接比较，已按可比数据分别展示。");
            continue;
          }
        }
        charts.push(...generated.charts);
        if (generated.notice) chartNotices.add(generated.notice);
      }
    }
    const notice = [...chartNotices].join("\n\n");
    const report = details.report as Record<string, unknown>;
    const gaps = Array.isArray(details.gaps) ? Array.from<unknown>(details.gaps) : [];
    if (targetCoverage?.missing_queries.length) {
      const missing = targetCoverage.missing_queries.map(({ org_name, time }) => {
        const period =
          time.date_selection === "latest_common" ? `截至${time.anchor_date}的最近共同统计日` :
          time.date_selection === "latest_snapshot"
            ? `截至${time.anchor_date}的最新可用数据`
            : (time.dates?.join("、") ??
              (time.start === time.end ? time.start : `${time.start}至${time.end}`));
        return `${org_name}（${period}）`;
      });
      gaps.push(`尚未完成${missing.join("、")}的查询，当前结果仅代表已查询部分。`);
    }
    const reportSummary =
      typeof report.summary === "string" ? report.summary : details.public_answer;
    let publicAnswer = details.public_answer;
    if (notice) publicAnswer += `\n\n${notice}`;
    const timeAlternatives = currentTimeAlternatives(usable, request);
    delete details.time_variants;
    details = {
      ...details,
      public_answer: publicAnswer,
      ...(targetCoverage ? { target_coverage: targetCoverage, gaps } : {}),
      ...(timeAlternatives.length ? { time_variants: timeAlternatives } : {}),
      ...(notice ? { partial_analysis: true, gaps: [...gaps, ...chartNotices] } : {}),
      report: {
        ...report,
        charts,
        ...(notice ? { summary: `${reportSummary}\n\n${notice}` } : {}),
      },
    };
    if (fallback) details = markPartialAnalysisReport(details, "corrections_exhausted");
    const finalReport = details.report as Record<string, unknown>;
    const presentation = finalReport.presentation;
    if (presentation && typeof presentation === "object" && !Array.isArray(presentation)) {
      const {document_title: verifiedTitle, ...view} = presentation as Record<string, unknown>;
      const title = typeof finalReport.summary === "string" ? reportHeading(finalReport.summary) : undefined;
      // 专题的观察值可能重建正文和中性标题；签发以最终事实回执为准。
      const complete = !fallback && details.partial_analysis === false && !details.narrative_repaired;
      const reportDocument = title && complete && (input.report && reportPlan
        ? title === reportHeading(payload.summary) : input.document_kind === "report" && verifiedTitle === title);
      finalReport.presentation = reportDocument
        ? {...view, document_kind: "report", document_title: title}
        : {...view, document_kind: "answer"};
    }
    details = {
      ...details,
      report: { ...finalReport, charts: layoutReportCharts(presentReportCharts(charts, details.value_presentations), finalReport, automaticCharts) },
    };
    return {
      content: [{ type: "text" as const, text: details.public_answer as string }],
      details,
      terminate: true,
    };
  } catch (caught) {
    const error =
      caught instanceof NarrativeReferenceError
        ? new BackendApiError(422, caught.message, "ANALYSIS_REPORT_FORMAT")
        : caught;
    if (signal?.aborted || (error instanceof BackendApiError && [401, 403].includes(error.status)))
      throw error;
    const invalid = error instanceof BackendApiError && error.status === 422;
    if (!(error instanceof BackendApiError)) {
      // 原始异常可能含 SQL 或凭据，只记录请求关联与调用帧；已知后端异常由后端审计。
      console.error(
        JSON.stringify({
          event: "inquiry_report_failed",
          request_id: request.requestId,
          operation_id: request.operationId,
          error_type: error instanceof Error ? error.constructor.name : "UnknownError",
          stack:
            error instanceof Error
              ? error.stack
                  ?.split("\n")
                  .filter((line) => line.trimStart().startsWith("at "))
                  .slice(0, 12)
              : undefined,
        }),
      );
    }
    return {
      content: [
        {
          type: "text" as const,
          text:
            error instanceof BackendApiError
              ? error.code === "INQUIRY_TARGET_INCOMPLETE"
                ? JSON.stringify({ message: error.message, target_coverage: error.details })
                : error.message
              : "回答校验未完成，请稍后重试。",
        },
      ],
      details: {
        kind: "analysis_answer",
        status: invalid ? "ARGUMENT_ERROR" : "error",
        retryable: invalid,
        ...(error instanceof BackendApiError && error.code === "INQUIRY_TARGET_INCOMPLETE"
          ? { validation_stage: "prerequisite", target_coverage: error.details }
          : {}),
        ...(error instanceof BackendApiError &&
          error.code === "ANALYSIS_REPORT_REFERENCE" &&
          typeof error.details === "object" && error.details !== null &&
          "reason" in error.details && error.details.reason === "unknown_draft_reference"
          ? { draft_reference_error: true,
              ...("empty_draft_run_ref" in error.details && typeof error.details.empty_draft_run_ref === "string"
                ? {empty_draft_run_ref: error.details.empty_draft_run_ref} : {}) } : {}),
        error_code:
          error instanceof BackendApiError
            ? (error.code ?? "INQUIRY_REPORT_FAILED")
            : "INQUIRY_REPORT_FAILED",
      },
    };
  }
}
