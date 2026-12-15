import type { AnswerPreviewForm, AnswerStreamPreview } from "../answerStream.js";
import { selectReportSources } from "../analysis/reportSources.js";
import { attributionFacts, emptyCurrentRun, inquiryBatchGaps, inquirySourceGaps, markPartialAnalysisReport } from "../tools/partialAnalysis.js";
import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentHarnessTool, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AskMetricRequestContext } from "../requestContext.js";
import { BackendApiError } from "../backendClient.js";
import { currentTurnEvidence, isCurrentAnalysisEvidence, type EvidenceReference } from "../answerEvidence.js";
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
import { CONVERSATION_REPLY, currentTurnMessages } from "../tools/turnContract.js";
import { isInquiryCalculation, type InquiryCalculation } from "./calculationTool.js";
import type { TimeAlternative } from "../business-context/types.js";
import { currentInquiryAnswerIntent, currentInquiryTarget, inquirySourceContext, inquiryTargetCoverage, inquiryTargetGaps, inquiryDeliveryScope } from "./target.js";
import { checkNumericClaims } from "./numericClaims.js";
import { verifiedCommonDateGaps } from "./view.js";

/** 只统计实际进入正文处理的回执；参数与准入失败由无进展及关闭阶段交付预算收敛。 */
export function inquiryAnswerAttempts(messages: AgentMessage[]): number {
  let attempts = 0,
    missingEvidenceAttempts = 0,
    hasEvidence = false;
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult") continue;
    const details = message.details as
      { kind?: string; error_code?: string; validation_stage?: string } | undefined;
    // Pi 的参数校验失败没有执行器回执，不能当成正文已接受过校验。
    if (
      (message.toolName === "analysis_answer" &&
        details?.validation_stage !== "prerequisite" &&
        ["analysis_answer", "business_report"].includes(details?.kind ?? "")) ||
      (message.toolName === CONVERSATION_REPLY &&
        !hasEvidence &&
        details?.kind === "conversation_reply")
    )
      attempts++;
    if (
      !hasEvidence &&
      message.toolName === "analysis_answer" &&
      details?.kind === "analysis_answer" &&
      details.validation_stage !== "prerequisite" &&
      details.error_code === "ANALYSIS_REPORT_EVIDENCE"
    )
      missingEvidenceAttempts++;
    if (!hasEvidence && currentTurnEvidence([message]).some(item =>
      item.evidence.kind === "analysis_evidence" && item.evidence.status === "succeeded")) {
      // 缺来源是尚未满足的前置条件；首次真正取得来源后才解除，不重置正文错误。
      attempts -= missingEvidenceAttempts;
      missingEvidenceAttempts = 0;
      hasEvidence = true;
    }
  }
  return attempts;
}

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
      description: "用户要求专题报告时设置。正文用body，归因报告用diagnosis；首行写# 加纯文本标题，空行后填写报告内容并引用真实依据。",
    })),
    diagnosis: Type.Optional(Type.String({
      minLength: 1, maxLength: 24000,
      description: "解释原因时用 diagnosis 交付有真实引用的事实正文，不另写 body。仅提交带引用的关键数据表，不写分析段落。用 interpretations 分清已核实的变化和待核查的原因。沿正式下钻关系查到有解释力的同级分项，同基期成对取齐，不止于中间汇总项。每个基期用{{引用|change}}对照关键增减额，不逐行复述。缺基期原值仍可用正式变动额。只有核定的组成关系和计算回执能支持定量贡献，对账相符不能证明经营原因。不要手写数字或公式。业务解读放入 interpretations。",
    })),
    interpretations: Type.Optional(Type.Array(Type.Object({
      text: Type.String({minLength: 1, maxLength: 1000,
        description: "每段只表达一项独立发现或核查建议。先用纯文字说明主要差异、抵消或转折。按需引用关键数值，常规取值用{{e1.v1}}，仅正式变动额用{{e1.v1|change}}。数字、近似值、百分比和倍数都不能手写。对账仅证明算术关系，未查明的原因和未解释差额不能写成事实。"}),
      evidence_refs: Type.Array(Type.String({minLength: 1, maxLength: 200}), {
        minItems: 1, maxItems: 20,
        description: "本段所用的证据短引用。可引用表里的原值、计算结果及原值在同批次同一机构同一日的正式比较指标。",
      }),
      comparisons: Type.Optional(Type.Array(Type.Object({
        input_refs: Type.Array(Type.String({minLength: 1, maxLength: 200}), {minItems: 1, maxItems: 2}),
        measure: Type.Union([Type.Literal("value"), Type.Literal("change"), Type.Literal("magnitude"), Type.Literal("rate")]),
        relation: Type.Union([Type.Literal("lt"), Type.Literal("eq"), Type.Literal("gt"), Type.Literal("same"), Type.Literal("opposite")]),
      }, {additionalProperties: false}), {
        maxItems: 20,
        description: "判断大小、同反向或走势时逐对声明数值关系。input_refs 为本段按左右顺序比较的两个引用。仅一个引用时限正式变动额或变动率与零比较。value 原值，change 有符号变动额，magnitude 变动额绝对值，rate 正式变动率。左对右 lt 小于、eq 相等、gt 大于，仅 change 或 rate 可用 same 变动同号或 opposite 变动异号。区分原值升降和对总项的作用，两项同增也可彼此抵消，不要为业务解释声明原值异号。跨机构、跨日只在 comparison_groups 内配对，逐对沿用已给的 input_refs 和原值 relation。趋势按相邻点。不同基期分开比较。勿用金额推断增速。",
      })),
    }, {additionalProperties: false}), {
      maxItems: 8,
      description: "比较、趋势及归因的首段直接给结论，后续段落只解释关键差异。相同结论合并，引用各自的操作数。归因用 diagnosis 交付数据表，其他分析用 body 交付数据表。解读和表格互补，简单取值或单点说明省略本字段。",
    })),
    body: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 24000,
        description:
          "简单问题或只有一个有效时点时，直接在此作答，省略 interpretations。提供 interpretations 时，本字段只填有引用的表格，所有解释只写入 interpretations，不重复写结论。数值使用回执引用。未指定单位时用{{e1.v1}}，服务端按正式定义展示。明确指定金额展示单位或保留两位小数时用{{e1.v1|format=money|unit=亿元}}，unit按题意用元、万元或亿元，未指定时选万元。要求未经换算的精确原值才用{{e1.v1|format=raw}}。两项相等只说明本次取值相等，不能据此断定第三项为零。报表日取值未注明起算日时只称报表值。增幅直接引用有符号值，变动额引用 change。只查到一天且另问其他期间时，先说明请求期间是否有数，再给参考值和唯一统计日。缺数原因只解释一次。比较以回执 comparison_groups 为准。金额变化不代表增速。单位未维护、百分比编码未确认时说明该项限制。引用已含单位，不额外附单位或手写换算。只问升降时用正式比较事实{{e1.v1|direction}}；问幅度时用{{e1.v1|change}}生成方向和幅度，或用{{e1.v1|signed}}展示有符号值。{{e1.v1|cite}}关联与回执展示一致的数值。按每行事实的 input_refs 找到对应的排名引用，例如{{e1.j1|format=ranking}}（已含第和名）。仅在问及均值且金额排名回执有mean时，用{{e1.j1|mean}}引用同日有数机构均值（含本机构），用{{e1.j1|difference_from_mean}}表示“本机构减均值”的有符号差额，避免重复写高低方向，不能用单家差额代替。问中位数时用{{e1.j1|median}}及{{e1.j1|difference_from_median}}（本机构减中位数），不得用均值或名次代替。排名计数用{{e1.j1|higher_count}}、{{e1.j1|lower_count}}、{{e1.j1|equal_count}}（相同值家数含该机构）；直接引用已核验筛选结论{{e1.j1}}。机构、指标、日期按引用归属表述。按本轮问题自由组织；缺口影响结论时如实说明，口径未确认的比例暂不用于分析。",
      }),
    ),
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

function commonGapForDraft(main: Source, sources: Source[], excludedRefs: string[], targetRef: string) {
  const {evidence} = main;
  const gaps = verifiedCommonDateGaps({...evidence});
  if (!gaps) return;
  const localFacts = new Set<string>();
  for (const source of sources) {
    if (source === main) continue;
    const receipt = inquirySourceContext(source.evidence);
    if (receipt.inquiry_scope_role || receipt.inquiry_target_snapshot?.ref !== targetRef) return;
    const atoms = source.evidence.evidence_items ?? [];
    const facts = new Set(atoms.filter(atom => atom.type === "fact" &&
      atom.value !== null && atom.value !== undefined && atom.value !== "").map(atom => atom.ref));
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
      "完成必要调查后依据真实结果交付自然正文。结合原问题、适用方案的说明和已取得的数据，用body交付事实，解释原因或贡献时改用diagnosis。分析结论写在interpretations，按实际证据附上比较关系。每段为独立判断，依赖该判断的理由放同段，独立核查建议另列一段。比较有可比数据时优先在此一次选 charts（同日同单位分组柱、趋势折线、排名条形），或省略让系统自动选图，无需先调用 analysis_chart。仅需文字或表格时传空数组。来源自动采用本轮成功查询或已鉴权读取的结果；历史结果须先analysis_read。校验错误按所指问题修正，已有数据不重复查询，确实缺少依据时可定向补查。图表只引用现有结果，不提交手写数值。",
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

class ConflictingMoneyUnits extends NarrativeReferenceError {}

function readDraftParagraph(text: string, rawRef: (ref: string) => string) {
  try {
    return {text, refs: narrativeEvidenceRefs(text).map(rawRef)};
  } catch (error) {
    if (!(error instanceof NarrativeReferenceError)) throw error;
    return {text, refs: [], error};
  }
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
  if (!input.diagnosis?.trim() && !input.body?.trim())
    throw new BackendApiError(422, "请提交完整回答正文。", "ANALYSIS_REPORT_SUMMARY");
  if (input.chart && input.charts !== undefined)
    throw new BackendApiError(
      422,
      "请使用charts或兼容的chart参数之一提交图表。",
      "ANALYSIS_REPORT_FORMAT",
    );
  const turnEvidence = (await request.answerEvidence?.()) ?? [];
  const needsTargetCoverage = Boolean(request.inquiryTargetContext && !request.inquiryAdmission);
  const deferTurnRead = preview && !needsTargetCoverage && !topicalReport;
  const messages = deferTurnRead ? [] : ((await request.turnMessages?.()) ?? []);
  const target = needsTargetCoverage ? currentInquiryTarget(messages, request.operationId) : undefined;
  const {attributionRequest, chartPreference} = currentInquiryAnswerIntent(messages, request.operationId);
  const overlappingBodies = input.diagnosis !== undefined && input.body !== undefined;
  if (overlappingBodies && (!target && !attributionRequest || topicalReport))
    throw new NarrativeReferenceError("请根据问题选择普通正文或归因分析，只提交一种。");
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
  const diagnostic = Boolean(attributionRequest) || input.diagnosis !== undefined && (!target || topicalReport);
  const attributed = Boolean(attributionRequest) && !fallback && !topicalReport;
  const attribution = attributed ? attributionFacts(messages, available, request.operationId) : undefined;
  const parentRefs = attribution?.parentRefs ?? [];
  let selected = overlappingBodies && !attributionRequest ? input.body : input.diagnosis ?? input.body;
  if (attribution && input.body && input.diagnosis && parentRefs.length) {
    // 归因短稿可能只解释一个基期。仅当完整正文覆盖其全部依据、补齐主项且没有跨范围引用时换稿。
    const diagnosis = readDraftParagraph(input.diagnosis, rawRef);
    const candidate = readDraftParagraph(input.body, rawRef);
    const refs = new Set(candidate.refs);
    const anchors = parentRefs.map(ref => attribution.currentFacts.get(ref));
    if (!diagnosis.error && !candidate.error && diagnosis.refs.every(ref => refs.has(ref))
        && parentRefs.every(ref => refs.has(ref)) && parentRefs.some(ref => !diagnosis.refs.includes(ref))
        && candidate.refs.every(ref => {
          const fact = attribution.currentFacts.get(ref);
          return fact && anchors.some(anchor => anchor?.org_code === fact.org_code && anchor?.date === fact.date);
        })) selected = input.body;
  }
  const body = selected ?? "";
  const narrative = normalizeReportNarrative({ body });
  const heading = topicalReport ? reportHeading(narrative.summary) : undefined;
  if (topicalReport && !preview && !fallback && !heading)
    throw new NarrativeReferenceError("专题报告首行使用“# 标题”，换行后填写报告正文。");
  // 专题首行是标题，单换行后的首段与后续段落都应独立核验证据。
  const bodyStart = heading ? narrative.summary.indexOf("\n") + 1 : 0;
  const paragraphs = narrative.summary.slice(bodyStart).split(/\n\s*\n/u)
    .filter(text => text.trim()).map(text => readDraftParagraph(text, rawRef));
  const blocks = heading ? [readDraftParagraph(heading, rawRef), ...paragraphs] : paragraphs;
  const formatError = blocks.find(block => block.error)?.error;
  const recoverDraft = fallback && preserveValidConclusions;
  const usableParagraph = (block: ReturnType<typeof readDraftParagraph>) =>
    !block.error && block.refs.every(ref => known.has(ref));
  const verifiedParagraphs = paragraphs.flatMap(block => {
    if (usableParagraph(block)) return [block];
    // 纠错耗尽后仅恢复有独立引用的完整句，表格及多行结构不拆开送审。
    if (!recoverDraft || block.text.includes("\n") || block.text.startsWith("|")) return [];
    return block.text.split(/(?<=[。！？；])/u)
      .map(text => readDraftParagraph(text, rawRef))
      .filter(part => part.refs.length && usableParagraph(part));
  });
  if (formatError) {
    if (!verifiedParagraphs.some(block => block.refs.length)) throw formatError;
    if (!recoverDraft) {
      throw new BackendApiError(422, formatError.message, "ANALYSIS_REPORT_FORMAT",
        {reason: "malformed_draft_reference"});
    }
  }
  let refs = [...new Set(blocks.flatMap(block => block.refs))];
  let unknownDraftRefs = refs.filter((ref) => !known.has(ref));
  const explicitSelections = chartPreference === "none"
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
  if (unknownDraftRefs.length && commonRun && commonRun === emptyRun && targetCoverage?.complete &&
      !preview && !fallback && !topicalReport && !chartChoices.length &&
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
  const omittedDraftRefs = Boolean(formatError || unknownDraftRefs.length);
  if (recoverDraft && (heading || omittedDraftRefs)) {
    // 仅保留正文实际使用的来源，原标题的断言与引用不能带进恢复结果。
    refs = [...new Set(verifiedParagraphs.flatMap(block => block.refs))];
    const retained = verifiedParagraphs.map(block => block.text);
    if (heading) retained.unshift("# 指标分析报告");
    narrative.summary = refs.length ? retained.join("\n\n") : "";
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
  // 解读可以单独展示本轮计算的差额，但不能借计算回执选入正文未使用的事实。
  if (!fallback && (attributionRequest || (!preview && input.interpretations?.length))) {
    const noteRefs = new Set((preview ? [] : input.interpretations ?? []).flatMap(note => [
      ...note.evidence_refs.map(rawRef), ...readDraftParagraph(note.text, rawRef).refs,
    ]));
    const cited = new Set(available.filter(({evidence}) =>
      isCurrentAnalysisEvidence(evidence, request.operationId) && evidence.inquiry_scope_role !== "reference",
    ).flatMap(({evidence}) => (evidence.evidence_items ?? []).filter(a =>
      a.type === "fact" && refs.includes(a.ref),
    ).map(a => a.ref)));
    for (const { evidence } of calculations) {
      for (const atom of evidence.evidence_items) {
        if (!atom.input_refs.every(ref => cited.has(ref))) continue;
        const reconcile = attributionRequest && atom.name === "reconcile" && atom.input_refs.length === 3;
        const comparison = evidence.execution_turn_id === request.operationId && noteRefs.has(atom.ref)
          && (atom.name === "difference" || atom.name === "change_rate") && atom.input_refs.length === 2;
        if (reconcile || comparison) referenced.add(atom.ref);
      }
    }
  }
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
  if (!refs.length && ((topicalReport && !fallback) || (reuseOnly && !gapRefs.length) || preview))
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
  const requestedFormats = new Map<string, NonNullable<ReturnType<typeof parseNarrativeReference>["format"]>>();
  let usesAnalysisModifier = false;
  let conflictingUnits = false;
  let explicitMoneyOnly = true;
  const summary = narrative.summary.replace(/\{\{([^{}]+)\}\}/gu, (_full, value: string) => {
    const { ref, citation, binding, format, comparison } = parseNarrativeReference(value);
    // change 只展示正式差额的方向和幅度，原子、取数方法和格式仍按来源核验。
    if (comparison && comparison !== "signed" && comparison !== "change") usesAnalysisModifier = true;
    const canonicalRef = rawRef(ref);
    explicitMoneyOnly &&= format?.kind === "money" && Boolean(format.unit) && !binding && !comparison && !citation;
    if (binding) factBindings.push({ ...binding, ref: canonicalRef });
    if (format) {
      const previous = requestedFormats.get(canonicalRef);
      if (previous && (previous.unit || format.unit) && (previous.kind !== format.kind || previous.unit !== format.unit))
        conflictingUnits = true;
      requestedFormats.set(canonicalRef, format);
    }
    const modifier = citation ? "cite" : comparison;
    const token = `{{${canonicalRef}${modifier ? "|" + modifier : ""}}}`;
    if (fallback && !known.has(canonicalRef)) return "〔引用不可核验〕";
    return token;
  });
  const directObservation = !usesAnalysisModifier
    && !omittedDraftRefs && !selectedCalculations.length && refs.every(ref => {
      const atom = known.get(ref);
      return atom?.type === "fact" && atom.value !== undefined && atom.value !== null;
    })
    && usable.every(({evidence}) => !("topic_execution" in evidence) && !evidence.plan?.inquiry
      && evidence.plan?.steps?.length && evidence.plan.steps.every(step => step.method === "observe"));

  if (conflictingUnits) {
    // 只丢弃同一个本轮金额事实的互斥展示要求。不能任选一个单位，也不能沿用草稿中的换算或判断。
    const message = "同一数值只指定一种展示单位，保留用户要求的单位后再提交。";
    const source = usable.length === 1 ? usable[0]?.evidence : undefined;
    const facts = source?.evidence_items?.filter(atom => atom.type === "fact") ?? [];
    const fact = facts[0];
    const metric = source?.metric_descriptors?.find(item => item.code === fact?.metric_code);
    if (!explicitMoneyOnly || !directObservation || topicalReport || input.diagnosis !== undefined ||
        attributionRequest || chartChoices.length || lineageRefs.size || !source || reuseOnly ||
        facts.length !== 1 || !fact || refs.length !== 1 || fact.ref !== refs[0] ||
        !metric?.unit || !["元", "万元", "亿元"].includes(metric.unit) ||
        ("unit" in fact && fact.unit !== metric.unit) ||
        metric.value_policy === "source_raw_v1" || fact.value_policy === "source_raw_v1")
      throw new NarrativeReferenceError(message);
    if (!fallback || preserveValidConclusions) throw new ConflictingMoneyUnits(message);
    requestedFormats.clear();
  }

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
  // 模型只选择展示单位。是否为已确认金额、换算和舍入均由服务端依来源核验。
  const formats = refs.flatMap(ref => {
    const metric = rawFacts.get(ref);
    const spec = requestedFormats.get(ref);
    const requested = spec?.kind;
    if (spec?.kind === "money" && spec.unit) return [{ref, kind: spec.kind, unit: spec.unit}];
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
  const hasScopeNotice = usable.some(({evidence}) => Boolean((evidence as {unresolved_org_notice?: string}).unresolved_org_notice));
  const planningGaps = [
    ...batchGaps, ...sourceGaps,
    ...(fallback && target?.time.date_selection === "latest_common" && !commonRefs
      ? ["尚未在同一次查询中核实全部指标和机构的共同统计日，单项结果只能按各自的实际日期参考。"] : []),
    ...(!hasScopeNotice && unresolved?.length ? [`${unresolved.join("、")}的机构身份或权限尚无法确认，本轮仅查询已确认机构。`] : []),
    ...(request.businessSkillUnavailable ? [
      "业务 Skill 暂不可用，已按正式指标和查询证据作答，依赖该方法的结论待核对。",
    ] : []),
    ...(omittedDraftRefs ? [
      "原回答中有依据无法核验，已省略对应内容，仅展示可核验的数据。",
    ] : []),
  ];
  planningGaps.push(...inquiryTargetGaps(targetCoverage));
  // 只比较实际展示过的引用。解读声明的依据和没有重复展示数值的建议不触发整理。
  const shown = new Set<string>();
  const prose = paragraphs.filter(block => {
    if (!block.text.split("\n").some(line => line.trimStart().startsWith("|"))) return true;
    for (const ref of block.refs) shown.add(ref);
    return false;
  });
  const hasTable = shown.size > 0;
  for (const item of input.interpretations ?? []) {
    for (const ref of readDraftParagraph(item.text, rawRef).refs) shown.add(ref);
  }
  const repeatedEvidence = !topicalReport && Boolean(input.interpretations?.length)
    && prose.some(block => block.refs.length > 0 && block.refs.every(ref => shown.has(ref)));

  function interpretationReference(token: string, value: string) {
    try {
      const {ref, citation, comparison, binding, format} = parseNarrativeReference(value);
      const canonical = rawRef(ref);
      const bodyFormat = requestedFormats.get(canonical);
      // 解读不能改写正文已核实的展示口径。冲突时原样交给后端做段级反馈。
      if (binding || (format && (format.kind !== bodyFormat?.kind || format.unit !== bodyFormat.unit))) return token;
      const modifier = citation ? "cite" : comparison;
      return "{{" + canonical + (modifier ? "|" + modifier : "") + "}}";
    } catch (error) {
      if (!(error instanceof NarrativeReferenceError)) throw error;
      return token;
    }
  }
  // 解读不参与选源或目标覆盖，只还原短引用。无效项交给后端逐段核验并记录修订。
  const interpretations = (diagnostic || input.interpretations?.length) && !preview && (!fallback || recoverDraft)
    ? (input.interpretations ?? []).map(({text, evidence_refs, comparisons}) => ({
        text: text.replace(/\{\{([^{}]+)\}\}/gu, interpretationReference),
        evidence_refs: evidence_refs.map(rawRef),
        ...(comparisons?.length ? {comparisons: comparisons.map(pair => ({
          ...pair, input_refs: pair.input_refs.map(rawRef),
        }))} : {}),
      }))
    : undefined;
  // 服务端重读不可变运行并校验权限、来源、范围、数字、单位和日期。
  const payload = {
    run_refs: runRefs,
    context_run_refs: contextRefs,
    ...inquiryDeliveryScope(targetCoverage, request.inquiryAdmission),
    ...(target && !target.organizations.scope && target.organizations.codes.length
      ? {requested_org_codes: target.organizations.codes} : {}),
    focus_refs: reuseOnly ? focusRefs : fallbackFocus,
    ...(parentRefs.length ? {attribution_refs: parentRefs} : {}),
    ...(interpretations ? {interpretations} : {}),
    ...(!preview && lineageRef ? {lineage_ref: lineageRef} : {}),
    // 保留正文与引用的邻接关系供后端复核，简短收尾在发送时统一清空草稿。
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
  };
  // 仅在后端指出无效段落时说明引用差异。不回显用户输入、原始 ID 或对日期作取舍。
  function interpretationIssues(invalid: number[], issues: unknown, feedback: unknown) {
    const at = (value: unknown, index: number) =>
      value && typeof value === "object" ? (value as Record<string, unknown>)[index] : undefined;
    function comparisonIssue(index: number) {
      const results = at(feedback, index);
      const mismatches = (interpretations?.[index - 1]?.comparisons ?? []).flatMap((_, pos) => {
        const allowed = at(results, pos + 1);
        if (!Array.isArray(allowed)) return [];
        const verified = ["lt", "eq", "gt", "same", "opposite"].filter(relation => allowed.includes(relation));
        return ["第" + (pos + 1) + "项" + (verified.length ? "仅支持 " + verified.join("/") : "按此口径不可比")];
      });
      return mismatches.length
        ? "的 comparisons 按原输入顺序，" + mismatches.join("，") + "。请同步修正文字与关系，区分数值升降和对总项的作用，去掉不成立的比较并保留已核实的变化"
        : "请对每个跨机构或跨期的指标按 comparison_groups 填 comparisons，注意负值的大小顺序。缺少可比对时按机构、统计日分段";
    }
    const short = new Map<string, string>();
    for (const [alias, ref] of aliases) if (!short.has(ref) && alias.length <= 18) short.set(ref, alias);
    const bodyField = selected === input.diagnosis ? "diagnosis" : "body";
    const reasons = new Map<string, number[]>();
    for (const index of invalid) {
      const missing = (interpretations?.[index - 1]?.evidence_refs ?? []).flatMap((ref, pos) =>
        refs.includes(ref) ? [] : [short.get(ref) ?? "第" + (pos + 1) + "个引用"]);
      const code = at(issues, index);
      const reason = missing.length && (!code || code === "reference") ? missing.slice(0, 4).join("、") + "不在选用的 " + bodyField + " 正文" :
        code === "comparison" ? comparisonIssue(index) :
        code === "scope" ? "请只引用所解释的机构和统计日对应的事实，其他日期仅单列参考" :
        code === "number" ? "有未核实的数字或引用。请保留有依据的判断，改成纯文字，不写日期、金额、百分比、倍数或约数，数值留在表格" : "请检查本段是否引用正文已交付的事实";
      reasons.set(reason, [...(reasons.get(reason) ?? []), index]);
    }
    return Array.from(reasons, ([reason, indices]) => "第" + indices.join("、") + "段" + reason + "。")
      .join("").slice(0, 300);
  }
  return {
    payload,
    interpretationIssues,
    repeatedEvidence,
    hasTable,
    canCorrectAnswer: !preview && !fallback && inquiryAnswerAttempts(messages) === 0,
    refs: refs.filter((ref) => known.has(ref)),
    usable,
    // 计算结果随身份提交后端核验，但没有绘图维度；自动选图仅忽略这些结果引用，保留父事实。
    calculationAtomRefs: new Set(
      selectedCalculations.flatMap(({ evidence }) =>
        evidence.evidence_items.map((atom) => atom.ref),
      ),
    ),
    selections,
    disableCharts: explicitSelections?.length === 0,
    deferTurnRead,
    automaticCharts: !lineageRef && explicitSelections === undefined && !prepared.length,
    runRefs,
    targetCoverage,
  };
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
    automaticCharts = true,
    form: AnswerPreviewForm = "body",
  ): Promise<AnswerStreamPreview | null | undefined> => {
    try {
      signal?.throwIfAborted();
      const input = {
        ...(form === "diagnosis" || form === "report_diagnosis" ? {diagnosis: body} : {body}),
        ...(form === "report_body" || form === "report_diagnosis" ? {document_kind: "report" as const} : {}),
      };
      const { payload, refs, usable, calculationAtomRefs, automaticCharts: allowAutomaticCharts, deferTurnRead } =
        await prepareInquiryReport(input, request, {
          preview: true,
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
        // 诊断解读可能在正文之后才到达，需全文核验的临时结果不能先作为正式分析发布。
        if (details.requires_text_check === true ||
            (payload.presentation?.profile === "diagnostic" && details.requires_full_summary === true)) {
          previous = undefined;
          return null;
        }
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
        // 参数结束后，仍按本轮已确定的文字偏好、选图和下钻方式决定是否预览常规图。
        if (automaticCharts && allowAutomaticCharts && bodyEvidence) {
          const report = { summary: text, body_evidence: bodyEvidence };
          const generated = await buildInquiryChart(
            usable,
            undefined,
            request,
            (verifiedNarrativeRefs(report, refs, true) ?? []).filter(
              (ref) => !calculationAtomRefs.has(ref),
            ),
            signal,
          );
          // 普通预览可跳过历史读取，但实际配图前必须与终稿核实同一轮的展示决定。
          const messages = deferTurnRead && generated.charts.length ? await request.turnMessages?.() : undefined;
          const waitForFinal = messages && (currentInquiryAnswerIntent(messages, request.operationId).chartPreference === "none"
            || inquiryCharts(messages).length > 0);
          result = { text, charts: waitForFinal ? [] :
            layoutReportCharts(presentReportCharts(generated.charts, details.value_presentations), report, true) };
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
  preserveValidConclusions = false,
) {
  try {
    const {
      payload,
      interpretationIssues,
      repeatedEvidence,
      hasTable,
      canCorrectAnswer,
      refs,
      usable,
      calculationAtomRefs,
      selections,
      automaticCharts,
      disableCharts,
      runRefs,
      targetCoverage,
    } = await prepareInquiryReport(input, request, { fallback, emptyDraftRun, preserveValidConclusions });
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
        ? preserveValidConclusions && payload.summary.trim()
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
    // 复用当前轮的回答纠错预算。首次只提示校正问题，第二次保留核验通过的部分。
    if (canCorrectAnswer && payload.interpretations) {
      const invalid = payload.interpretations.flatMap((_, i) =>
        Array.isArray(details.invalid_interpretations) && details.invalid_interpretations.includes(i + 1) ? [i + 1] : []);
      const missing = details.missing_interpretation === true && !payload.interpretations.length;
      if (missing || invalid.length || repeatedEvidence) {
        const task = missing ? "请补写 interpretations。" : !invalid.length ? "" :
          "请仅重写 interpretations 第" + invalid.join("、") + "段。" + interpretationIssues(invalid, details.interpretation_issues, details.comparison_feedback);
        const layout = !repeatedEvidence ? "保留其他有效解读和事实。"
          : hasTable ? "正文有段落重复引用表格已有数据。请将独立发现和建议并入 interpretations，事实正文只留带引用的表格。"
          : "正文和解读重复展示同一组数值。请合并成简洁的 body，或保留数据表格、用 interpretations 只讲发现。";
        const calculation = repeatedEvidence && hasTable && !payload.calculation_refs?.length && !payload.attribution_refs
          ? "需要同指标差额时先用 analysis_calculate 的 compare，表格直接引用 difference，勿展示未求值的算式。"
          : "";
        throw new BackendApiError(422, task + layout + calculation +
          "每段用 evidence_refs 关联依据。删去无证据的数量及依赖该数量的推论，把同段其余正确说明和独立建议分别保留为独立的解读项。请重新提交修改后的 analysis_answer，无需重查。",
          "ANALYSIS_REPORT_FORMAT");
      }
    }
    if (canCorrectAnswer && Number(details.missing_comparison_count) > 0)
      throw new BackendApiError(422, "请补齐缺少的机构或相邻时点比较。仅在 comparisons 中绑定实际比较的原值，另列的建议与限定保留，不必重新查询。", "ANALYSIS_REPORT_FORMAT");
    await checkNumericClaims(details, request, canCorrectAnswer, signal);
    const report = details.report as Record<string, unknown>;
    const verifiedRefs = verifiedNarrativeRefs(report, refs, automaticCharts) ?? [];
    const charts: BusinessReportChart[] = [];
    const chartNotices = new Set<string>();
    if (automaticCharts || (payload.lineage_ref && !report.lineage && !selections.length)) {
      const generated = await buildInquiryChart(
        usable,
        undefined,
        request,
        verifiedRefs.filter((ref) => !calculationAtomRefs.has(ref)),
        signal,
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
          details.value_presentations,
        );
        if (!generated.charts.length && choice.selection.type === "grouped_bar") {
          // 来源与正文关联已通过；只重排本次选中的真实点，不扩取正文其他指标或机构。
          const recovered = await buildInquiryChart(
            usable,
            undefined,
            request,
            choice.selection.evidence_refs,
            signal,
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
    const gaps = Array.isArray(details.gaps) ? Array.from<unknown>(details.gaps) : [];
    if (targetCoverage?.missing_queries.length) {
      for (const gap of payload.planning_gaps ?? []) if (!gaps.includes(gap)) gaps.push(gap);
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
      ...(notice ? { partial_analysis: true, result_completeness: "partial", gaps: [...gaps, ...chartNotices] } : {}),
      report: {
        ...report,
        charts,
        ...(notice ? { summary: `${reportSummary}\n\n${notice}` } : {}),
      },
    };
    if (fallback && preserveValidConclusions) {
      if (details.partial_analysis === true)
        details = {...details, fallback_reason: "corrections_exhausted"};
    } else if (fallback) {
      details = markPartialAnalysisReport(details, "corrections_exhausted");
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
    // 空图清单也是签发结果，拒图或未生成可比图时，历史和实时页面均不能从数据明细重新选图。
    const deliveredCharts = layoutReportCharts(presentReportCharts(charts, details.value_presentations), finalReport, automaticCharts);
    if (disableCharts || !deliveredCharts.length) {
      const view = finalReport.presentation;
      finalReport.presentation = {
        ...(view && typeof view === "object" ? view : {}),
        default_result_view: "table",
      };
    }
    details = {
      ...details,
      report: { ...finalReport, charts: deliveredCharts },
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
        ...(caught instanceof ConflictingMoneyUnits ? { draft_money_conflict: true } : {}),
        ...(error instanceof BackendApiError && error.code === "INQUIRY_TARGET_INCOMPLETE"
          ? { validation_stage: "prerequisite", target_coverage: error.details }
          : {}),
        ...(error instanceof BackendApiError &&
          typeof error.details === "object" && error.details !== null &&
          "reason" in error.details &&
          (error.code === "ANALYSIS_REPORT_REFERENCE" && error.details.reason === "unknown_draft_reference" ||
           error.code === "ANALYSIS_REPORT_FORMAT" && error.details.reason === "malformed_draft_reference")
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
