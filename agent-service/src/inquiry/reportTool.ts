import { Check } from "typebox/value";
import type { AnswerPreviewCharts, AnswerPreviewForm, AnswerStreamPreview } from "../answerStream.js";
import { selectReportSources } from "../analysis/reportSources.js";
import { emptyCurrentRun, inquiryBatchGaps, inquirySourceGaps, inquiryTargetGaps, markPartialAnalysisReport } from "../tools/partialAnalysis.js";
import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentHarnessTool, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AskMetricRequestContext } from "../requestContext.js";
import { BackendApiError } from "../backendClient.js";
import { queryResultStatus } from "../queryResultStatus.js";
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
  buildReportChart,
  presentReportCharts,
  reportChartHasNarrativeEvidence,
  reportChartSchema,
  type BusinessReportChart,
} from "../analysis/reportCharts.js";
import { layoutReportCharts } from "../analysis/reportChartLayout.js";
import { buildInquiryChart, inquiryCharts } from "./chartTool.js";
import { currentTurnMessages, discoveryAnswer } from "../tools/turnContract.js";
import {preparedDiscovery} from "./discovery.js";
import { isInquiryCalculation, type InquiryCalculation } from "./calculationTool.js";
import { cohortDependencies, turnCohorts } from "./cohortTool.js";
import type { TimeAlternative } from "../business-context/types.js";
import { currentInquiryAnswerIntent, currentInquiryTarget, inquiryTargetCoverage, readInquiryTargetSnapshot } from "./target.js";
import { hasPreviousAnswerSources } from "./comparisonConclusions.js";

const lineageChartSchema = Type.Object({
  type: Type.Literal("lineage"),
  evidence_refs: Type.Array(Type.String({minLength: 1, maxLength: 200}), {
    minItems: 1, maxItems: 1,
    description: "归因下钻图，只选择正文中主指标的一个正式增减金额事实，如 e1.v2。",
  }),
}, {additionalProperties: false});

const parameters = Type.Object(
  {
    discovery_answer: Type.Optional(Type.String({minLength:1, maxLength:2000,
      description:"仅同时问范围或指标目录时填写，用自然语言说明已核实的目录范围。金额、比率和取数结论只写入body。"})),
    document_kind: Type.Optional(Type.Literal("report", {
      description: "用户要求专题报告时设置。body首行写# 加纯文本标题，空行后分段引用本轮依据。限字简报按用户要点分配篇幅，每点用一句话和最关键的数据，避免重复引用。",
    })),
    diagnosis: Type.Optional(Type.String({minLength: 1, maxLength: 24000})),
    // 共同日缺失时，建议与不可直接比较的正文分开提交。旧会话仍可沿用此字段。
    missing_inputs: Type.Optional(Type.String({
      maxLength: 1000,
      description: "分行写向谁索取哪些同日资料及用途，不写数值、引用、表格或比较结论。用户未要求补数建议时填空字符串。",
    })),
    charts: Type.Optional(
      Type.Array(Type.Union([...reportChartSchema.anyOf, lineageChartSchema]), {
        maxItems: 12,
        description:
          "在 body 前选择本次回答的图。归因或明确下钻时可选一张 lineage，常规比较按需选柱图等。只要文字或表格时传 []，所有图均关闭。省略时按正文自动配常规图。与旧 chart 参数二选一。",
      }),
    ),
    chart: Type.Optional(reportChartSchema),
    body: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 24000,
        description:
          "自然回答原问题。正式数值可用{{e1.v1}}，单位和换算由服务端根据正式指标定义确定。用户要求原值、原单位或需引用受限指标的原始记录时，使用{{e1.v1|format=raw}}。单位未维护、百分比编码未确认时说明该项限制。引用已含单位，不额外附单位或手写换算。正式比较按回执方向写“同比增加{{e1.v1|magnitude}}”或“同比减少{{e1.v1|magnitude}}”，零值写持平。magnitude仅展示绝对值；表格或带符号的数值用{{e1.v1|signed}}。只问升降用{{e1.v1|direction}}。{{e1.v1|cite}}只关联出处，页面不显示数值。排名行{{e1.j1|higher_count}}为严格高于本行的家数，lower_count为低于本行，equal_count为同值含本行，三者合计才是有数家数。median为中位数，mean为含本行均值，mean_excluding_self为剔除本行均值。相应差额用difference_from_median、difference_from_mean、difference_from_mean_excluding_self（本行减参照，已说明高低可加|magnitude）；筛选引用{{e1.j1}}已含条件、范围和命中家数。未签发时说明限制，不报家数。机构、指标、日期按引用归属表述。按本轮问题自由组织；缺口影响结论时如实说明，口径未确认的比例暂不用于分析。",
      }),
    ),
  },
  { additionalProperties: false },
);

type Source = EvidenceReference & {
  evidence: AnalysisEvidence & { time_variants?: TimeAlternative[] };
};

/** 模型可见参数和实际提交共用这一条件，缺数范围仍由后端重新核实。 */
/** 正文是否有可引用的本轮数值由正式回执决定，和查询方法、主题无关。 */
export function onlyVerifiedEmptyQueries(items: readonly EvidenceReference[], operationId: string): boolean {
  const runs = items.filter(({evidence}) => evidence.kind === "analysis_evidence");
  return runs.length > 0 && runs.every(({evidence}) => {
    const source = evidence as Partial<AnalysisEvidence> & {execution_mode?: string; has_fact_conflicts?: boolean};
    const result = queryResultStatus(evidence);
    return emptyCurrentRun(evidence, operationId) && !source.result_reused && !source.has_fact_conflicts &&
      source.execution_mode === "inquiry" && result.status === "completed" &&
      ["no_values", "no_records", "null_values"].includes(result.data_status);
  });
}

// 旧调用只传建议、以及提前收敛相同查询的范围不随正文协议扩大。
export function onlyEmptyObservations(items: readonly EvidenceReference[], operationId: string): boolean {
  return onlyVerifiedEmptyQueries(items, operationId) && items.every(({evidence}) => {
    if (evidence.kind !== "analysis_evidence") return true;
    const steps = (evidence as Partial<AnalysisEvidence>).plan?.steps;
    return !("topic_execution" in evidence) && Array.isArray(steps) && steps.length > 0 &&
      steps.every(step => step.method === "observe") && queryResultStatus(evidence).data_status !== "null_values";
  });
}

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
      "完成必要调查后用一份body回答原问题。解释原因或贡献时，区分已证实的同期间线索与仍缺少的依据。按本轮问题和方案说明决定配图，需要比较时先用 charts 选择图形和真实引用，再写 body，仅需文字或表格时传空数组。来源自动采用本轮成功查询或已鉴权读取的结果，历史结果须先analysis_read。校验错误按所指问题修正，已有数据不重复查询，确实缺少依据时可定向补查。图表只引用现有结果，不提交手写数值。",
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
          && input.diagnosis === undefined) {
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

function reportHeading(markdown: string): string | undefined {
  return /^# [ \t]*([^\s][^\r\n]*)\r?\n(?=\s*\S)/u.exec(markdown)?.[1]?.trim();
}

/** 正式交付和预览共享来源、引用及计算身份转换，数值仍由后端统一核验。 */
async function prepareInquiryReport(
  input: Static<typeof parameters>,
  request: AskMetricRequestContext,
  options: {
    fallback?: boolean;
    preview?: boolean;
    emptyDraftRun?: string | undefined;
    preserveValidConclusions?: boolean;
  } = {},
) {
  const { fallback = false, preview = false, preserveValidConclusions = false } = options;
  const topicalReport = input.document_kind === "report";
  if (input.body !== undefined && input.diagnosis !== undefined && input.body !== input.diagnosis)
    throw new NarrativeReferenceError("两份正文不同，请用body重新提交一份完整回答。");
  const draft = input.body ?? input.diagnosis;
  // 旧客户端偶尔把模型建议拆在独立字段。有正文时合并校验，空字段也不能切回旧的生成方式。
  const advice = input.missing_inputs?.trim();
  const body = !fallback && draft?.trim() && advice && !draft.includes(advice)
    ? draft + "\n\n" + advice : draft;
  // 模型偶尔将工具信封写进正文参数。预览和正式提交共用入口，只拒绝协议标记，不解析或执行其中的参数。
  if (body && /<\/?(?:[｜|]DSML[｜|]|tool_calls?\b|analysis_chart\b|invoke\s+name\s*=)/iu.test(body))
    throw new NarrativeReferenceError("正文含工具标签。保留已有分析，图表用 charts 和已有引用提交，正文只写给用户的内容。");
  const turnEvidence = (await request.answerEvidence?.()) ?? [];
  const textOnly = !input.chart && !input.charts?.length;
  const legacyAdvice = textOnly && !topicalReport && !preview && body === undefined &&
    input.missing_inputs !== undefined && onlyEmptyObservations(turnEvidence, request.operationId);
  if (!legacyAdvice && !body?.trim())
    throw new BackendApiError(422, "请提交完整回答正文。", "ANALYSIS_REPORT_SUMMARY");
  if (input.chart && input.charts !== undefined)
    throw new BackendApiError(
      422,
      "请使用charts或兼容的chart参数之一提交图表。",
      "ANALYSIS_REPORT_FORMAT",
    );
  const needsTargetCoverage = Boolean(request.inquiryTargetContext && !request.inquiryAdmission);
  const narrative = body === undefined ? {summary: "", sections: []} : normalizeReportNarrative({ body });
  const draftRefs = narrativeEvidenceRefs(narrative.summary);
  // 纯文字可能依据本轮集合。只有直接引用普通事实的预览才可跳过读取本轮工具消息。
  const messages = !preview || needsTargetCoverage || topicalReport || input.charts?.length ||
    turnEvidence.some(item => item.analysisUse?.cohort) ||
    !draftRefs.length || draftRefs.some(ref => /^c\d+(?:\.|$)/u.test(ref))
    ? ((await request.turnMessages?.()) ?? []) : [];
  const target = needsTargetCoverage ? currentInquiryTarget(messages, request.operationId) : undefined;
  const {attributionRequest, chartPreference, summaryOnly = request.inquirySummaryOnly} =
    currentInquiryAnswerIntent(messages, request.operationId);
  const targetCoverage = target ? inquiryTargetCoverage(messages, target, request) : undefined;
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
  const calculations = turnEvidence.filter(
    (item): item is EvidenceReference & { evidence: InquiryCalculation } =>
      isInquiryCalculation(item.evidence) &&
      item.evidence.execution_turn_id === request.operationId &&
      item.evidence.run_refs.every((ref) =>
        available.some((source) => source.evidence.run_ref === ref),
      ),
  );
  const sourcesWithCalculations = [...available, ...calculations];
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
  const refs = [...new Set(draftRefs.map(rawRef))];
  const cohorts = fallback ? new Map<string, never>() : turnCohorts(messages, request.operationId, available);
  // 无内联引用时，集合仍需复算。存在新主查询时不默认带入无关历史或辅助范围。
  const mainRuns = new Set(available.filter(({evidence}) =>
    isCurrentAnalysisEvidence(evidence, request.operationId) && evidence.inquiry_scope_role !== "reference",
  ).map(({evidence}) => evidence.run_ref));
  const citedSets = [...cohorts.values()].filter(r => r.refs.some(ref => refs.includes(ref)));
  const citedRuns = new Set(available.filter(({evidence}) =>
    evidence.evidence_items?.some(atom => refs.includes(atom.ref))).map(({evidence}) => evidence.run_ref));
  const selectedSets = citedSets.length ? citedSets : [...cohorts.values()].filter(r => {
    // 分批主查询本来就全部交付。正文引用其中一批时仍能沿用联合分析，但不借父集合带入无关历史。
    if (!refs.length && !mainRuns.size) return true;
    const runs = cohortDependencies(cohorts, [r.plan.set_id]).flatMap(item => item.plan.run_refs);
    return runs.every(run => mainRuns.has(run) || citedRuns.has(run)) &&
      (!refs.length || runs.some(run => citedRuns.has(run)));
  });
  const replay = cohortDependencies(cohorts, selectedSets.map(r => r.plan.set_id));
  for (const result of selectedSets) {
    for (const ref of result.refs) known.set(ref, {ref, type:"observation", judgment_kind:"cohort"});
  }
  const unknownDraftRefs = refs.filter((ref) => !known.has(ref));
  const explicitSelections = summaryOnly || chartPreference === "none"
    ? [] : input.charts ?? (input.chart ? [input.chart] : undefined);
  const lineageRefs = new Set(explicitSelections?.filter(selection => selection.type === "lineage")
    .flatMap(selection => selection.evidence_refs).map(rawRef));
  const prepared = explicitSelections === undefined ? inquiryCharts(messages) : [];
  const chartChoices =
    explicitSelections !== undefined
      ? explicitSelections.filter(selection => selection.type !== "lineage").map((selection) => ({
          selection: { ...selection, evidence_refs: selection.evidence_refs.map(rawRef) },
          run_refs: [] as string[],
        }))
      : preview ? [] : prepared;
  const selections = chartChoices.map((choice) => ({
    ...choice,
    available:
      choice.run_refs.every((ref) => available.some((item) => item.evidence.run_ref === ref)) &&
      choice.selection.evidence_refs.every((ref) => known.has(ref)),
  }));
  const emptyRun = available.length === 1 && !calculations.length
    ? emptyCurrentRun(available[0]!.evidence, request.operationId) : undefined;
  const batchGaps = inquiryBatchGaps(messages, request.operationId);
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
      ...(!citedSets.length ? replay.map(r => r.plan.set_id) : []),
      ...gapRefs,
      // 选图不扩展预览的取数范围；未写到的图表数据留到正式报告鉴权。
      ...selections
        .filter((choice) => !preview && choice.available)
        .flatMap((choice) => choice.selection.evidence_refs),
    ]),
  ];
  const referenced = new Set(focusRefs);
  // 直接按运行身份保留来源，不能把来源第一条事实当成模型引用。
  const analysisRuns = new Set(replay.flatMap(r => r.plan.run_refs));
  const selectedCalculations = calculations.filter((item) =>
    item.evidence.evidence_items.some((atom) => referenced.has(atom.ref)),
  );
  // 后端按整份计算回执重验来源，正文仍只引用选中的测算项。
  for (const item of selectedCalculations)
    for (const atom of item.evidence.evidence_items)
      for (const ref of atom.input_refs) referenced.add(ref);
  const {
    sources: usable,
    runRefs,
    contextRunRefs: contextRefs,
  } = selectReportSources(available, request.operationId, referenced, analysisRuns);
  const historical = usable.filter((item) => contextRefs.includes(item.evidence.run_ref));
  const reuseOnly = historical.length === usable.length;
  // 已回读但正文未选用的历史不属于交付来源，也不能掩盖本次查空。
  const empty = onlyVerifiedEmptyQueries(usable, request.operationId);
  const historyAvailable = empty && (
    (target?.parentRef && hasPreviousAnswerSources(request)) ||
    available.some(({ evidence }) => !isCurrentAnalysisEvidence(evidence, request.operationId))
  );
  // 同一次纠正提示格式与回读要求，避免只挪动标题就用完保留段的纠正机会。
  const analytical = !fallback && (replay.length > 0 ||
    usable.some(({analysisUse, evidence}) => analysisUse?.topic ||
      ("topic_execution" in evidence && !!evidence.topic_execution)));
  if (!analytical && topicalReport && !preview && !fallback && !reportHeading(narrative.summary)) {
    const guidance = historyAvailable && !refs.length
      ? "本次补查为空。如要保留前文数据，先用 analysis_read 回读对应来源，将手写数值改为本轮引用，再提交完整报告。"
      : "";
    throw new NarrativeReferenceError("专题报告首行使用“# 标题”，换行后填写报告正文。" + guidance);
  }
  // 缺数报告没有可引用的本期数值，交由后端核实原始快照并指出需要回读的段落。
  if (!analytical && !refs.length && ((topicalReport && !empty && !fallback) || (reuseOnly && !gapRefs.length) || (preview && !empty))) {
    const lengthHint = topicalReport && !preview
      ? `本稿去除空白和标记后约${[...narrative.summary.replace(/[\s*#_~|]/gu, "")].length}个字符。对照用户要求，若超限先压缩篇幅，再替换引用。未回读的旧数值须先回读或省略。`
      : "";
    throw new BackendApiError(
      422,
      "请用真实引用明确本次关注的指标。将正文中手写的数值和单位替换为{{e1.v1}}等回执引用。cite不显示数值，不能用它替换金额。" + lengthHint,
      "ANALYSIS_REPORT_REFERENCE",
      // 纯回读漏选事实只影响本稿。修订稿须重新选取并核验引用，预览仍等待后续段落。
      { reason: reuseOnly && !preview ? "missing_draft_reference" : "missing_body_reference" },
    );
  }
  const factBindings: Array<{
    ref: string;
    org_code: string;
    metric_code: string;
    date: string;
  }> = [];
  const legacyFormats = new Map<string, string>();
  let usesAnalysisModifier = false;
  const summary = narrative.summary.replace(/\{\{([^{}]+)\}\}/gu, (_full, value: string) => {
    const { ref, citation, binding, format, comparison } = parseNarrativeReference(value);
    // 幅度、带符号数值和旧版完整变动短语都只控制展示，原子、取数方法和格式仍按来源核验。
    if (comparison && !["signed", "magnitude", "change"].includes(comparison)) usesAnalysisModifier = true;
    const canonicalRef = rawRef(ref);
    if (binding) factBindings.push({ ...binding, ref: canonicalRef });
    if (format) legacyFormats.set(canonicalRef, format.kind);
    const modifier = citation ? "cite" : comparison;
    // 局部恢复保留引用边界，后端据此隔离错行。无效引用不参与来源选择。
    return `{{${canonicalRef}${modifier ? "|" + modifier : ""}}}`;
  });
  const directObservation = !usesAnalysisModifier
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
  // 目录事实的源单位与展示格式由服务端确定。只兼容旧回执的原值展示与已核验排名。
  const formats = refs.flatMap(ref => {
    const metric = rawFacts.get(ref);
    const requested = legacyFormats.get(ref);
    const atom = known.get(ref);
    if (requested === "raw" && atom?.type === "fact") return [{ref, kind: "raw"}];
    if (metric) {
      if (!metric.source_value_encoding && (directObservation || requested === "ratio") && unconfirmedRatio(metric))
        return [{ref, kind: "ratio"}];
      if (requested === "ratio" && !metric.source_value_encoding)
        return [{ref, kind: "raw"}];
    }
    return !fallback && requested === "ranking" && atom && "judgment_kind" in atom && atom.judgment_kind === "ranking"
      ? [{ref, kind: "ranking"}] : [];
  });
  const diagnostic = !empty && (Boolean(attributionRequest) || input.body === undefined && (!target || topicalReport));
  const attributed = Boolean(attributionRequest) && diagnostic && !fallback && !topicalReport;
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
  if (!analytical && !fallback && diagnostic && directObservation && !refs.length && !gapRefs.length)
    throw new BackendApiError(422,
      "正文没有事实引用。用回执里的实际引用替换手写数字，例如{{e1.v1}}。上文数值先用analysis_read核验，未计算的比例请省略或用analysis_calculate计算。",
      "ANALYSIS_REPORT_REFERENCE", {reason: "missing_draft_reference"});
  // 混合调查中的个别原值或未知比例只限制该项的展示；其余已核验事实仍可组织自然分析。
  const rawOnly = refs.length > 0 && refs.every(ref => formats.some(format => format.ref === ref &&
    (format.kind === "raw" && rawFacts.has(ref) || format.kind === "ratio" && rawFacts.has(ref) && !rawFacts.get(ref)?.source_value_encoding)));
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
  const scopeNotices = new Set(usable.flatMap(({evidence}) => {
    const notice = (evidence as {unresolved_org_notice?: string}).unresolved_org_notice;
    return notice ? [notice] : [];
  }));
  if (!scopeNotices.size && unresolved?.length)
    scopeNotices.add(`${unresolved.join("、")}的机构身份或权限尚无法确认，本轮仅查询已确认机构。`);
  if (target?.organizations.scope_gap) scopeNotices.add(target.organizations.scope_gap);
  const planningGaps = [
    ...batchGaps, ...sourceGaps,
    ...(fallback && target?.time.date_selection === "latest_common" && !commonRefs
      ? ["尚未在同一次查询中核实全部指标和机构的共同统计日，单项结果只能按各自的实际日期参考。"] : []),
    ...[...scopeNotices].filter(item => !sourceGaps.includes(item)),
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
    ...(replay.length ? {cohorts:{
      plans: replay.map(r => r.plan),
      fingerprints: Object.fromEntries(replay.map(r => [r.plan.set_id, r.fingerprint])),
    }} : {}),
    ...(!fallback && !legacyAdvice
      ? {narrative_contract: analytical ? "analysis_v1" as const : "model_v1" as const} : {}),
    ...(summaryOnly ? { summary_only: true } : {}),
    context_run_refs: contextRefs,
    ...(historyAvailable ? { history_available: true } : {}),
    focus_refs: reuseOnly ? focusRefs : fallbackFocus,
    ...(!preview && parentRefs.length ? {attribution_refs: parentRefs} : {}),
    ...(!preview && lineageRef ? {lineage_ref: lineageRef} : {}),
    summary,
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
    ...(!preview && (legacyAdvice || (fallback && preserveValidConclusions)) && advice
      ? {missing_inputs: advice} : {}),
  };
  return {
    payload,
    aliases,
    scopeNotices,
    discovery: preparedDiscovery(messages, request.operationId),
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
  };
}

/** 预览与正式交付复用同一套引用校验、图形选择和单位换算。 */
async function buildVerifiedCharts(
  { refs, usable, calculationAtomRefs, selections, automaticCharts, runRefs }: Awaited<ReturnType<typeof prepareInquiryReport>>,
  report: unknown,
  valuePresentations: unknown,
  request: AskMetricRequestContext,
  signal?: AbortSignal,
  preview = false,
) {
  const verifiedRefs = verifiedNarrativeRefs(report, refs, automaticCharts) ?? [];
  const charts: BusinessReportChart[] = [];
  const chartNotices = new Set<string>();
  if (automaticCharts) {
    const generated = await buildInquiryChart(
      usable,
      undefined,
      request,
      verifiedRefs.filter((ref) => !calculationAtomRefs.has(ref)),
      signal,
    );
    charts.push(...presentReportCharts(generated.charts, valuePresentations));
    if (generated.notice) chartNotices.add(generated.notice);
  } else {
    for (const choice of selections) {
      // 流式阶段只画已逐点核验的图。饼图另需核对组成关系，留给正式报告一次性处理。
      if (preview && (choice.selection.type === "pie" ||
        !choice.selection.evidence_refs.every(ref => verifiedRefs.includes(ref)))) continue;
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
        valuePresentations,
      );
      if (!generated.charts.length && choice.selection.type === "grouped_bar") {
        // 只用原选点拆成可比的柱图或折线图，按实际展示的来源判断是否有遗漏。
        const refs = choice.selection.evidence_refs;
        const split = buildReportChart(usable, undefined, refs);
        const recovered = presentReportCharts(split.charts, valuePresentations)
          .filter((chart) => chart.unit.trim());
        if (recovered.length) {
          charts.push(...recovered);
          const shown = new Set(recovered.flatMap((chart) => chart.source_refs));
          if (refs.some((ref) => !shown.has(ref)))
            chartNotices.add("分组图已按可比数据拆开，部分选定数据未能绘图。");
          continue;
        }
      }
      charts.push(...presentReportCharts(generated.charts, valuePresentations));
      if (generated.notice) chartNotices.add(generated.notice);
    }
  }
  return { charts, chartNotices };
}

type PreviewBodyEvidence = { paragraph: number; evidence_refs: string[]; chart_refs?: unknown };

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
    previewCharts: AnswerPreviewCharts = true,
    form: AnswerPreviewForm = "body",
  ): Promise<AnswerStreamPreview | null | undefined> => {
    try {
      signal?.throwIfAborted();
      const selections = typeof previewCharts === "object" ? previewCharts.selections : undefined;
      const input = {
        ...(selections && Check(parameters.properties.charts, selections) ? { charts: selections } : {}),
        ...(form === "diagnosis" || form === "report_diagnosis" ? {diagnosis: body} : {body}),
        ...(form === "report_body" || form === "report_diagnosis" ? {document_kind: "report" as const} : {}),
      };
      const prepared = await prepareInquiryReport(input, request, { preview: true });
      const { payload, automaticCharts } = prepared;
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
        const draw = previewCharts === true ? automaticCharts : !!prepared.selections.length;
        if (draw && bodyEvidence) {
          const report = { summary: text, body_evidence: bodyEvidence };
          const { charts } = await buildVerifiedCharts(
            prepared, report, details.value_presentations, request, signal, true,
          );
          result = { text, charts: layoutReportCharts(charts, report, automaticCharts) };
        } else if (previewCharts && previous?.bodyEvidence) {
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
            "ANALYSIS_REPORT_SUMMARY_ONLY",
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

/** 只把公开的校验位置和纠正方式送回原模型，不透传异常对象或内部快照。 */
export function reportCorrection(error: BackendApiError, aliases = new Map<string, string>()) {
  const code = error.code ?? "INQUIRY_REPORT_FAILED";
  if (code === "INQUIRY_TARGET_INCOMPLETE")
    return {code, action: "complete_target", message: error.message, target_coverage: error.details};
  const detail = error.details as {issues?: unknown; reason?: unknown; truncated?: unknown} | undefined;
  const readable = new Map([...aliases].map(([alias, ref]) => [ref, alias]));
  const issues = Array.isArray(detail?.issues) ? detail.issues.slice(0, 12).flatMap((item: unknown) => {
    if (!item || typeof item !== "object" || !("code" in item) || !("message" in item) ||
        typeof item.code !== "string" || typeof item.message !== "string") return [];
    // 只返回当前模型可见的短引用，不能把内部运行标识或其他段落的数值当作正确答案。
    const references = "source_refs" in item && Array.isArray(item.source_refs)
      ? item.source_refs.flatMap((ref:unknown) => typeof ref === "string" ? readable.get(ref) ?? [] : []).slice(0, 12) : [];
    return [{code: item.code, message: item.message,
      ...("location" in item && typeof item.location === "string" ? {location: item.location} : {}),
      ...(references.length ? {paragraph_refs: references} : {})}];
  }) : [];
  return {
    code, action: "revise_answer",
    ...(typeof detail?.reason === "string" ? {reason: detail.reason} : {}),
    issues: issues.length ? issues : [{code, message: error.message}],
    ...(detail?.truncated === true ? {truncated: true} : {}),
    instruction: "保留有效事实、分析、限定和建议，只修正指出的问题及依赖结论，重新提交完整回答。paragraph_refs 是该段已有来源，请核对原回执的指标、对象和日期后引用，不可按数值猜测。已有的正常缺数无需再查。",
  };
}

/** 事实恢复复用同一来源转换；fallback 只由内部运行模块传入，不属于模型参数。 */
export async function executeInquiryReport(
  input: Static<typeof parameters>,
  request: AskMetricRequestContext,
  signal?: AbortSignal,
  fallback = false,
  emptyDraftRun?: string,
  preserveValidConclusions = false,
) {
  let draftAliases = new Map<string, string>();
  try {
    const prepared = await prepareInquiryReport(input, request, { fallback, emptyDraftRun, preserveValidConclusions });
    const { payload, scopeNotices, discovery, refs, usable, calculationAtomRefs, automaticCharts, targetCoverage } = prepared;
    draftAliases = prepared.aliases;
    // 目录原文和分析正文一起交给后端，避免在正式核验完成后追加未经核验的业务结论。
    const supplement = discovery ? await discoveryAnswer(request, payload.summary_only
      ? {...discovery, summary_only:true, pending:discovery.pending.map(({index,status})=>({index,status}))}
      : discovery, payload.summary_only || fallback ? undefined : input.discovery_answer, signal, true) : undefined;
    const legacySupplement = supplement && "answer_origin" in supplement.details &&
      supplement.details.answer_origin === "model_rendered";
    const naturalSupplement = supplement && !legacySupplement && "answer" in supplement.details
      ? supplement.details.answer : undefined;
    if (naturalSupplement) payload.summary = [payload.summary, naturalSupplement].filter(Boolean).join("\n\n");
    const verifiedSourceRefs = new Set(
      [
        ...usable.flatMap(({ evidence }) =>
          evidence.evidence_items?.map(({ ref }) => ref) ?? [],
        ),
        ...calculationAtomRefs,
      ],
    );
    let details = await request.backend.analysisReport(
      fallback
        ? preserveValidConclusions && (refs.length > 0 || payload.missing_inputs)
          ? {
              ...payload,
              fact_bindings: payload.fact_bindings.filter(({ref}) =>
                verifiedSourceRefs.has(ref),
              ),
              ...(payload.value_refs
                ? {value_refs: payload.value_refs.filter((ref) =>
                    verifiedSourceRefs.has(ref),
                  )}
                : {}),
              ...(payload.value_formats
                ? {
                    value_formats: payload.value_formats.filter(({ref}) =>
                      verifiedSourceRefs.has(ref),
                    ),
                  }
                : {}),
              fallback: true,
              preserve_valid_conclusions: true,
            }
          : {
              ...payload, summary: "", sections: [], fact_bindings: [], fallback: true,
              concise_incomplete: true,
            }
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
    const report = details.report as Record<string, unknown>;
    const { charts, chartNotices } = await buildVerifiedCharts(
      prepared, report, details.value_presentations, request, signal,
    );
    const gaps = Array.isArray(details.gaps) ? Array.from<unknown>(details.gaps) : [];
    const notice = [...chartNotices].join("\n\n");
    gaps.push(...inquiryTargetGaps(targetCoverage));
    // 图表状态和未确认范围随范围栏展示，不改正文或其段落锚点。
    const visibleNotices = payload.summary_only && scopeNotices.size
      ? ["部分机构尚未核实，当前结果仅覆盖已确认范围。"] : scopeNotices;
    const statusNotes = [...new Set([...visibleNotices, ...chartNotices])];
    const view = report.presentation as Record<string, unknown> | undefined;
    const scope = typeof view?.scope === "string" ? view.scope : "";
    let publicAnswer = details.public_answer;
    let statusView;
    let legacySummary;
    if (payload.narrative_contract && scope && publicAnswer.startsWith(scope)) {
      const additions = statusNotes.filter(item => !publicAnswer.includes(item));
      if (additions.length) {
        const updated = [scope, ...additions].join(" · ");
        statusView = {...view, scope: updated};
        publicAnswer = updated + publicAnswer.slice(scope.length);
      }
    } else {
      // 旧回执没有独立范围栏，保留其历史展示方式。
      let summary = typeof report.summary === "string" ? report.summary : publicAnswer;
      for (const item of statusNotes) {
        if (!publicAnswer.includes(item)) publicAnswer += `\n\n${item}`;
        if (!summary.includes(item)) summary += `\n\n${item}`;
      }
      if (statusNotes.length) legacySummary = summary;
    }
    const timeAlternatives = currentTimeAlternatives(usable, request);
    delete details.time_variants;
    details = {
      ...details,
      public_answer: publicAnswer,
      ...(payload.summary_only ? { inquiry_summary_only: true } : {}),
      ...(targetCoverage ? { target_coverage: targetCoverage } : {}),
      ...(timeAlternatives.length ? { time_variants: timeAlternatives } : {}),
      ...(notice || scopeNotices.size ? { partial_analysis: true } : {}),
      gaps: [...new Set([...gaps, ...chartNotices, ...scopeNotices])],
      report: {
        ...report,
        charts,
        ...(statusView ? {presentation: statusView} : {}),
        ...(legacySummary ? {summary: legacySummary} : {}),
      },
    };
    if (fallback && preserveValidConclusions) {
      if (details.partial_analysis === true)
        details = {...details, fallback_reason: "corrections_exhausted"};
    } else if (fallback) {
      details = markPartialAnalysisReport(details, "corrections_exhausted");
    }
    if (discovery && supplement) {
      // 只展开模型明确要求的旧目录引用。缺失或无效的补充说明记缺口，不拼接目录模板。
      const text = "answer" in supplement.details ? supplement.details.answer : undefined;
      const currentReport = details.report as Record<string, unknown>;
      const valid = "answer" in supplement.details && (!naturalSupplement ||
        (typeof details.public_answer === "string" && details.public_answer.includes(naturalSupplement)));
      details = {...details,
        ...(legacySupplement && text ? {
          public_answer: [details.public_answer,text].join("\n\n"),
          report:{...currentReport,summary:[currentReport.summary ?? details.public_answer,text].join("\n\n")},
        } : {}),
        ...(valid ? {discovery_sources:discovery.history_sources} : {}),
        ...(!valid ? {gaps:[...new Set([...details.gaps as string[], "目录补充说明未能核实。"])]} : {}),
        ...(!valid || "partial" in supplement.details ? {partial_analysis:true}:{}),
      };
    }
    const finalReport = details.report as Record<string, unknown>;
    const presentation = finalReport.presentation;
    if (presentation && typeof presentation === "object" && !Array.isArray(presentation)) {
      const {document_title: verifiedTitle, ...view} = presentation as Record<string, unknown>;
      const title = typeof finalReport.summary === "string" ? reportHeading(finalReport.summary) : undefined;
      // 专题的观察值可能重建正文和中性标题；签发以最终事实回执为准。
      const complete = !fallback && details.partial_analysis === false && !details.narrative_repaired;
      const reportDocument = title && complete && input.document_kind === "report" && verifiedTitle === title;
      finalReport.presentation = reportDocument
        ? {...view, document_kind: "report", document_title: title}
        : {...view, document_kind: "answer"};
    }
    details = {
      ...details,
      report: { ...finalReport, charts: layoutReportCharts(charts, finalReport, automaticCharts) },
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
    const feedback = invalid ? reportCorrection(error, draftAliases) : undefined;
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
      terminate: false,
      ...(feedback ? {correction:feedback} : {}),
      content: [
        {
          type: "text" as const,
          text: feedback ? JSON.stringify(feedback) :
            error instanceof BackendApiError ? error.message : "回答校验未完成，请稍后重试。",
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
          "reason" in error.details && (error.details.reason === "unknown_draft_reference" ||
            error.details.reason === "missing_draft_reference")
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
