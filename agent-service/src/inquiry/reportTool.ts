import { isDeepStrictEqual } from "node:util";
import { Check } from "typebox/value";
import type { AnswerPreviewForm, AnswerStreamPreview } from "../answerStream.js";
import { catalogBindingState } from "../analysis/bindings.js";
import { selectReportSources } from "../analysis/reportSources.js";
import { attributionFacts, emptyCurrentRun, inquiryBatchGaps, inquirySourceGaps, markPartialAnalysisReport } from "../tools/partialAnalysis.js";
import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentHarnessTool, AgentMessage } from "@earendil-works/pi-agent-core";
import type { AskMetricRequestContext } from "../requestContext.js";
import { activeRoundExecution } from "../roundExecution.js";
import { BackendApiError } from "../backendClient.js";
import { currentTurnEvidence, isCurrentAnalysisEvidence, type EvidenceReference } from "../answerEvidence.js";
import type { AnalysisEvidence } from "../analysis/tools.js";
import {
  investigationAnchors,
  narrativeEvidenceRefs,
  normalizeReportNarrative,
  parseNarrativeReference,
  NarrativeReferenceError,
  verifiedNarrativeRefs,
  reportFeedbackKeys,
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
import { CONVERSATION_REPLY, currentTurnMessages, restoreTurnDiscovery } from "../tools/turnContract.js";
import { isInquiryCalculation, type InquiryCalculation } from "./calculationTool.js";
import type { TimeAlternative } from "../business-context/types.js";
import { deliverRecordDates, recordDateEvidence } from "./availabilityAnswer.js";
import { countOnlyFilter, currentInquiryAnswerIntent, currentInquiryTarget, inquirySourceContext, inquiryTargetCoverage, inquiryTargetGaps, inquiryDeliveryScope } from "./target.js";
import { isCalendarDate } from "../tools/shared.js";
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

const proposedFields = Type.Array(Type.String({minLength: 1, maxLength: 200}), {
  minItems: 1, maxItems: 4, uniqueItems: true,
});

const parameters = Type.Object(
  {
    record_dates: Type.Optional(Type.Union([Type.Literal("list"), Type.Literal("range")], {
      description: "只回答所选范围有没有记录及记录日期。list 列出各日，range 提供起止日期和天数。其他目标仍用取数或分析工具。",
    })),
    document_kind: Type.Optional(Type.Literal("report", {
      description: "用户要求专题报告时设置。正文用body，归因报告用diagnosis；首行写# 加纯文本标题，空行后填写报告内容并引用真实依据。",
    })),
    diagnosis: Type.Optional(Type.String({
      minLength: 1, maxLength: 24000,
      description: "追因时选填。已有 comparisons 就可省略。额外事实只填 answer_ref，按重点分段，空行分开。主项已绑定。已核实的差异与待核查的原因分别放在 interpretations 的 comparisons 和 investigation。不抄数字，不重复写结论。",
    })),
    interpretations: Type.Optional(Type.Array(Type.Object({
      purpose: Type.Optional(Type.Union([Type.Literal("observation"), Type.Literal("hypothesis"), Type.Literal("follow_up")], {
        description: "独立观察、待验证假设或核查建议，每项一个判断。",
      })),
      investigation: Type.Optional(Type.Object({
        // 可选附言留给后端按字段校验，空串也不能阻断同次提交的比较与调查问题。
        decision: Type.Optional(Type.String({maxLength: 1000,
          description: "用户要决定是否继续。用一句简短的问句说清再查一步能区分哪几种情况，会影响哪项业务选择。不要写数字、结论或预设其中一种已经成立。",
        })),
        question: Type.Optional(Type.String({minLength: 1, maxLength: 300,
          description: "只写待查问题本身。起点数据已由 evidence_refs 提供。不能再写金额、数字、日期或引用。涉及方向、构成或主次时问是否成立，不预设答案。",
        })),
        approach: Type.Optional(Type.String({minLength: 1, maxLength: 500,
          description: "写出下一步要查的对象和参照，说明如何区分相互竞争的解释。不预设分项可加总。",
        })),
        condition: Type.Optional(Type.String({minLength: 1, maxLength: 160,
          description: "业务假设。选择一种尚待验证的机制，不写已发生了什么。与 rationale 成对使用，均不含数字或引用。",
        })),
        rationale: Type.Optional(Type.String({minLength: 1, maxLength: 320,
          description: "这一段接在“若假设成立”后面。直接说明会影响哪个经营判断、可以如何应对。只谈核实之后的判断与行动，不反推成因、主次或贡献，不重述已有事实。",
        })),
        inspect: Type.Optional(proposedFields),
        group_by: Type.Optional(proposedFields),
        contrast: Type.Optional(proposedFields),
        sign: Type.Optional(Type.Union([Type.Literal("lt"), Type.Literal("gt")], {
          description: "hypothesis 可单独检验一项尚未取值的同基期正式变动是否为负 lt 或为正 gt。只作待验证问题。",
        })),
      }, {additionalProperties: false,
        description: "只提交待核实的分析，不能含数字、日期、数值引用或断定的原因。用已展示的一项 evidence_refs 为起点。question 和 approach 成对写核查目标和方法。decision 说明对判断的价值，避免重复事实。",
      })),
      followup_codes: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 200}), {
        minItems: 1, maxItems: 8, uniqueItems: true,
        description: "建议继续核查具体指标时，选所引单项事实同批 followup_metrics 的 code。使用 follow_up，不混用 comparisons。候选不代表已有数值。",
      })),
      text: Type.Optional(Type.String({minLength: 1, maxLength: 1000,
        description: "可选的观察原文。数值直接用本段的 {{引用}} 或 {{引用|change}}，禁止抄数字。缺依据的原因改为待查问题。"})),
      evidence_refs: Type.Optional(Type.Array(Type.String({minLength: 1, maxLength: 200}), {
        minItems: 1, maxItems: 20,
        description: "比较已提供 input_refs 时可省略。调查只选一条正文事实作起点。",
      })),
      comparisons: Type.Optional(Type.Array(Type.Object({
        input_refs: Type.Array(Type.String({minLength: 1, maxLength: 200}), {minItems: 1, maxItems: 2}),
        measure: Type.Union([Type.Literal("value"), Type.Literal("change"), Type.Literal("magnitude"), Type.Literal("rate")]),
        relation: Type.Optional(Type.Union([
          Type.Literal("order"), Type.Literal("direction"), Type.Literal("offset"),
          Type.Literal("lt"), Type.Literal("eq"), Type.Literal("gt"), Type.Literal("same"), Type.Literal("opposite"),
        ], {
          description:"省略或选 order 由系统按原值核算大小。只比较两个变动方向是否一致选 direction，金额变动用 measure=change，变动率用 rate。前者反向抵消后者必须有正式构成且已对账才可选 offset。",
        })),
      }, {additionalProperties: false}), {
        maxItems: 20,
        description: "一对可比事实填两个 input_refs。value 原值，magnitude 增减金额的大小，change 有符号差额，rate 正式增幅。核算高低无需 relation。只有正式变化与零比才用单个引用。跨机构、跨日期按 comparison_groups，趋势逐段比。",
      })),
    }, {additionalProperties: false}), {
      maxItems: 8,
      description: "可选。按重要性选关键发现。普通报数、已知变动和查空无需填写。每项只提交 comparisons 或一项独立的 investigation。",
    })),
    body: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 24000,
        description:
          "事实正文。简单取值只需 answer_ref，多项按分析重点分段放引用。不要在这里重复撰写判断或解释，先用 interpretations 提交。值用 {{e1.v1}}，变动额用 {{e1.v1|change}}，升降用 |direction，增幅用原引用。单位已含，指定金额可用 {{e1.v1|format=money|unit=亿元}}，原值用 |format=raw。数据不足说清影响。报表日不代表累计起点。按需引用样本 |sample_count 或排名 {{e1.j1|format=ranking}}。",
      }),
    ),
    chart: Type.Optional(reportChartSchema),
    charts: Type.Optional(
      Type.Array(Type.Union([...reportChartSchema.anyOf, lineageChartSchema]), {
        maxItems: 12,
        description:
          "选择本次回答的图。归因或明确下钻时可选一张 lineage，常规比较按需选柱图等。只要文字或表格时传 []，所有图均关闭。省略时按正文自动配常规图。",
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

type AnswerPart = Record<string, unknown>;
const partObject = (value: unknown): value is AnswerPart =>
  !!value && typeof value === "object" && !Array.isArray(value);

// 追因和普通解读共享同一份内部协议。只接受能无损拆回原字段的独立计划，不能借相邻比较补出处。
function investigationNote(value: unknown) {
  if (!partObject(value)) return;
  const {purpose, evidence_refs: source, ...investigation} = value;
  const evidence_refs = typeof source === "string" ? [source] : source;
  const note = {purpose:purpose ?? "follow_up", ...(evidence_refs === undefined ? {} : {evidence_refs}), investigation};
  return Check(parameters.properties.interpretations.items, note) ? note : undefined;
}

function normalizeAnswerParts(input: AnswerPart) {
  const schema = parameters.properties.interpretations;
  if (input.interpretations !== undefined && !Array.isArray(input.interpretations)) return;
  const parts: unknown[] = input.interpretations ?? [];
  const notes: unknown[] = [];
  const comparisons = input.comparisons;
  if (comparisons !== undefined && (!Array.isArray(comparisons) || !comparisons.length)) return;
  const plans = input.investigation === undefined ? [] :
    Array.isArray(input.investigation) ? input.investigation : [input.investigation];
  if (!plans.length && input.investigation !== undefined) return;
  for (const part of parts) {
    if (!partObject(part)) return;
    if (Check(schema.items, part)) {
      if (comparisons && part.comparisons) return;
      notes.push(part);
    } else if (Array.isArray(part.investigation)) {
      // 不合并冲突的比较、来源或正文。重复的关系须逐字段完全相同，包括操作数的顺序。
      if (Object.keys(part).some(key => key !== "investigation" && key !== "comparisons") ||
          !part.investigation.length || part.investigation.some(item => !partObject(item) || !item.evidence_refs)) return;
      if (part.comparisons !== undefined) {
        if (!Array.isArray(part.comparisons) || !part.comparisons.length) return;
        if (comparisons) {
          if (!part.comparisons.every(pair => comparisons.some(another => isDeepStrictEqual(pair, another)))) return;
        } else notes.push({comparisons:part.comparisons});
      }
      notes.push(...part.investigation.map(investigationNote));
    } else {
      const plan = investigationNote(part);
      if (!plan || !plan.investigation.question || !plan.investigation.approach || !plan.evidence_refs) return;
      notes.push(plan);
    }
  }
  if (comparisons) {
    const observation = {comparisons};
    if (notes.length && parts.every(part =>
      partObject(part) && Array.isArray(part.investigation))) notes.unshift(observation);
    else notes.push(observation);
  }
  notes.push(...plans.map(investigationNote));
  if (input.followup_codes !== undefined) notes.push({purpose:"follow_up",followup_codes:input.followup_codes});
  if (!notes.length || !Check(schema, notes)) return;
  input.interpretations = notes;
  delete input.comparisons;
  delete input.investigation;
  delete input.followup_codes;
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
      "交付已有证据。只查数用 body 引用。分析用 interpretations，每个关键对比只提交 comparisons；解释业务意义时另写 investigation，交给用户决定是否继续。不要再提交一遍分析全文。",
    prepareArguments: (args) => {
      if (!args || typeof args !== "object" || Array.isArray(args))
        throw new Error("回答参数必须是对象。");
      // 兼容升级前尚未执行的调用；来源不再由模型重复筛选，其余参数仍交给原 schema 校验。
      const input = { ...(args as Record<string, unknown>) };
      delete input.evidence_refs;
      // 追因的额外选值可直接传一组回执的 answer_ref，逐项限于完整的值引用。
      // 普通正文、混入文字或纯标注的输入仍走原校验，不从段落中猜选事实。
      if (Array.isArray(input.diagnosis) && input.diagnosis.length && input.diagnosis.every(ref =>
        typeof ref === "string" && /^\{\{[^{}|\s]+(?:\|(?:change|signed))?\}\}$/u.test(ref)))
        input.diagnosis = input.diagnosis.join(" ");
      normalizeAnswerParts(input);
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

function readDraftParagraph(text: string, rawRef: (ref: string) => string, selection?: "display") {
  try {
    return {text, refs: narrativeEvidenceRefs(text, selection).map(rawRef)};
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
  const previewComparisons = preview && Boolean(input.interpretations?.some(note => note.comparisons?.length));
  const topicalReport = input.document_kind === "report";
  if (!input.diagnosis?.trim() && !input.body?.trim() && !input.interpretations?.some(n => n.comparisons?.length))
    throw new BackendApiError(422, "请提交完整回答正文。", "ANALYSIS_REPORT_SUMMARY");
  if (input.chart && input.charts !== undefined)
    throw new BackendApiError(
      422,
      "请使用charts或兼容的chart参数之一提交图表。",
      "ANALYSIS_REPORT_FORMAT",
    );
  const turnEvidence = (await request.answerEvidence?.()) ?? [];
  const needsTargetCoverage = Boolean(request.inquiryTargetContext && !request.inquiryAdmission);
  const deferTurnRead = preview && !needsTargetCoverage && !request.inquiryAdmission?.targets.length && !topicalReport;
  const messages = deferTurnRead ? [] : ((await request.turnMessages?.()) ?? []);
  const target = needsTargetCoverage ? currentInquiryTarget(messages, request.operationId) : undefined;
  const {attributionTarget, attributionRequest, attributionGoal, chartPreference} =
    currentInquiryAnswerIntent(messages, request.operationId, request.inquiryAdmission);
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
  // 关闭图表或保留已通过的正文时，本轮已绑定的解释目标仍需核验。
  const attribution = attributionRequest && (!fallback || preserveValidConclusions)
    ? attributionFacts(messages, available, request.operationId, attributionTarget) : undefined;
  const parentRefs = attribution?.parentRefs ?? [];
  // 增幅也能定位本轮取证坐标，但只有正式差额能成为血缘或贡献计算起点。
  const changeRefs = [...new Set([...parentRefs, ...(attribution?.selectedChanges ?? [])])];
  const observation = attributed && attributionGoal === "cause" && !changeRefs.length
    ? attribution?.observation : undefined;
  const coordinates = (observation ? [observation] : changeRefs).map(ref => attribution?.currentFacts.get(ref));
  function inSelectedScope(ref: string) {
    const fact = attribution?.currentFacts.get(ref);
    // 同一报表日也可能有不同基期。选择的正式变化不能用另一基期的分项替代。
    return fact && fact.role !== "base" &&
      coordinates.some(anchor => anchor && anchor.org_code === fact.org_code && anchor.date === fact.date &&
        (!anchor.period || !fact.period || anchor.period === fact.period));
  }
  let selected = overlappingBodies && !attributionRequest ? input.body : input.diagnosis ?? input.body;
  if (attribution && input.body && input.diagnosis && parentRefs.length) {
    // 归因短稿可能只解释一个基期。仅当完整正文覆盖其全部依据、补齐主项且没有跨范围引用时换稿。
    const diagnosis = readDraftParagraph(input.diagnosis, rawRef);
    const candidate = readDraftParagraph(input.body, rawRef);
    const refs = new Set(candidate.refs);
    if (!diagnosis.error && !candidate.error && diagnosis.refs.every(ref => refs.has(ref))
        && parentRefs.every(ref => refs.has(ref)) && parentRefs.some(ref => !diagnosis.refs.includes(ref))
        && candidate.refs.every(inSelectedScope)) selected = input.body;
  }
  let body = selected ?? "";
  // 纯选值段和比较操作数都是模型的显式选择。同一事实只列一次，不把说明、引用标注或
  // 方向升级为数值；未知来源、历史值及独立参考项仍由原来的引用验证流程处理。
  const valueSelection = !body.replace(/\{\{[^{}|]+(?:\|(?:change|signed))?\}\}/gu, "").trim();
  const comparisonOnly = target && !diagnostic && !topicalReport && !fallback && valueSelection;
  if ((!preview || previewComparisons) && input.interpretations?.some(note => note.comparisons?.length) &&
      (comparisonOnly || attributed && attribution && (valueSelection || !body.includes("{{") && !body.includes("}}")))) {
    const scope = comparisonOnly || observation ? target ?? attributionTarget : undefined;
    const current = new Set(available.flatMap(({evidence}) => {
      if (!scope || evidence.execution_turn_id !== request.operationId ||
          evidence.inquiry_scope_role || !isCurrentAnalysisEvidence(evidence, request.operationId)) return [];
      const {start, end, dates, anchor_date} = scope.time;
      return (evidence.evidence_items ?? []).flatMap(atom =>
        atom.type === "fact" && atom.role !== "base" && atom.value !== undefined && atom.value !== null &&
        atom.org_code && scope.organizations.codes.includes(atom.org_code) && evidence.org_codes?.includes(atom.org_code) &&
        atom.date && isCalendarDate(atom.date) && (!start || atom.date >= start) && (!end || atom.date <= end) &&
        (!dates?.length || dates.includes(atom.date)) && (!anchor_date || atom.date <= anchor_date) ? [atom.ref] : []);
    }));
    const selected = new Set(valueSelection ? readDraftParagraph(body, rawRef).refs : []);
    const groups = input.interpretations.flatMap(note => {
      if (note.investigation || note.followup_codes || note.purpose && note.purpose !== "observation" ||
          valueSelection && body && note.text) return [];
      const declared = note.evidence_refs && new Set(note.evidence_refs.map(rawRef));
      return note.comparisons?.flatMap(check => {
        const operands = check.input_refs.map(rawRef);
        if (observation && !current.has(observation)) return [];
        if (!operands.length || !operands.every(ref => (!declared || declared.has(ref)) &&
            (!scope || current.has(ref)) && (comparisonOnly || inSelectedScope(ref)))) return [];
        // 以原值为起点时，即使两个操作数已经在正文中，也要保留主项。对照不改变用户指定的基期。
        if (observation && !operands.includes(observation)) operands.unshift(observation);
        const added = operands.filter(ref => !selected.has(ref));
        for (const ref of added) selected.add(ref);
        return added.length ? [added.map(ref => "{{" + ref + "}}").join(" ")] : [];
      }) ?? [];
    });
    if (groups?.length) {
      // 只交比较时，重叠操作数属于同一组依据。不要把第二对新增的一个值单独变成正文。
      body = !body && attributed ? groups.join(" ") :
        [valueSelection ? body : "", ...groups].filter(Boolean).join("\n\n");
      request.diagnostics?.record("answer.recover_comparisons", {count:selected.size}, "info");
    }
  }
  // 补齐本轮已核实且要求展示的变化，不将辅助分项自动加入正文。
  if (attributed && attribution?.selectedChanges.length && (!preview || previewComparisons) && body) {
    const draft = readDraftParagraph(body, rawRef);
    if (!draft.error && draft.refs.length && draft.refs.every(ref => known.has(ref))) {
      const displayed = new Set([...body.matchAll(/\{\{([^{}]+)\}\}/gu)].flatMap(match => {
        const {ref, citation, comparison} = parseNarrativeReference(match[1] ?? "");
        return citation || comparison === "direction" ? [] : [rawRef(ref)];
      }));
      const omitted = attribution.selectedChanges.filter(ref => !displayed.has(ref));
      if (omitted.length)
        body = [omitted.map(ref => "{{" + ref + "}}").join(" "), body].join("\n\n");
    }
  }
  if (!body.trim())
    throw new BackendApiError(422, "请提交完整回答正文。", "ANALYSIS_REPORT_SUMMARY");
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
  // 独立证据段是恢复单位。不得按句号截掉错误引用后留下依赖该引用的推论。
  const verifiedParagraphs = paragraphs.flatMap(block => {
    if (usableParagraph(block)) return [block];
    if (!recoverDraft) return [];
    // 仅从坏段提取仍可核实的引用本身，交给后端按真实坐标展示，不能沿用原文的主语或判断。
    return [...new Set(block.refs)].filter(ref => {
      const atom = known.get(ref);
      // 失去上下文后只展示有完整坐标的原值，派生量不能脱离其输入和比较顺序。
      return atom?.type === "fact" && atom.org_code && atom.date && atom.metric_code && atom.value !== null && atom.value !== undefined;
    }).map(ref => readDraftParagraph("{{" + ref + "}}", rawRef));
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
  const filterCountOnly = !diagnostic && !topicalReport && countOnlyFilter(messages, request.operationId);
  const explicitSelections = chartPreference === "none" || filterCountOnly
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
  const sampleInputs = new Map(available.flatMap(({evidence}) =>
    (evidence.sample_counts ?? []).map(item => [item.ref, item.input_refs] as const)));
  const focusRefs = [
    ...new Set([
      ...refs.filter((ref) => known.has(ref)),
      ...[...narrative.summary.matchAll(/\{\{([^{}|]+)\\?\|sample_count\}\}/gu)]
        .flatMap(match => sampleInputs.get(rawRef(match[1] ?? "")) ?? []),
      ...gapRefs,
      ...selections
        .filter((choice) => choice.available)
        .flatMap((choice) => choice.selection.evidence_refs),
    ]),
  ];
  const referenced = new Set(focusRefs);
  const noteCalculations = new Set<string>();
  // 附言不会新增事实。比较与调查分别核验模型选取的操作数和起点。
  const notes = (!preview || previewComparisons) && (!fallback || recoverDraft) ? input.interpretations?.flatMap((note, i) => {
    const operands = note.comparisons?.flatMap(pair => pair.input_refs);
    const inline = !note.purpose || note.purpose === "observation";
    const refs = note.evidence_refs ?? [...new Set(operands?.length ? operands :
      inline ? readDraftParagraph(note.text ?? "", rawRef, "display").refs : [])];
    if (!refs.length || refs.length > 20) {
      // 无来源段没有可修正的事实绑定，禁止借邻段授信，独立事实与建议照常核验。
      request.diagnostics?.record("answer.unbound_note", {index: i + 1, count: refs.length}, "info");
      return [];
    }
    return [{...note, evidence_refs: refs, originalIndex: i + 1}];
  }) : undefined;
  // 解读可以单独展示本轮计算的差额，但不能借计算回执选入正文未使用的事实。
  if ((!fallback || recoverDraft) && (attributionRequest || notes?.length)) {
    // 待查项只依赖已交付的事实。附言不能把另一次计算选入报告，导致整份报告依赖它。
    const noteRefs = new Set((notes ?? [])
      .filter(note => !note.investigation && !note.followup_codes?.length && (!note.purpose || note.purpose === "observation"))
      .flatMap(note => {
        const declared = note.evidence_refs.map(rawRef);
        if (!note.comparisons?.length)
          return [...declared, ...readDraftParagraph(note.text ?? "", rawRef).refs];
        const operands = new Set(note.comparisons.flatMap(pair => pair.input_refs.map(rawRef)));
        return declared.filter(ref => operands.has(ref));
      }));
    // 本轮新计算可以使用明确引用、已重新鉴权的历史取值。归因对账仍只认本轮主项。
    const cited = new Set<string>(), currentInputs = new Set<string>();
    for (const {evidence} of available) {
      if (evidence.inquiry_scope_role === "reference") continue;
      for (const atom of evidence.evidence_items ?? []) {
        if (atom.type !== "fact" || !refs.includes(atom.ref)) continue;
        cited.add(atom.ref);
        if (isCurrentAnalysisEvidence(evidence, request.operationId)) currentInputs.add(atom.ref);
      }
    }
    for (const { evidence } of calculations) {
      for (const atom of evidence.evidence_items) {
        if (!atom.input_refs.every(ref => cited.has(ref))) continue;
        const reconcile = attributionRequest && atom.name === "reconcile" && atom.input_refs.length === 3
          && atom.input_refs.every(ref => currentInputs.has(ref));
        const comparison = evidence.execution_turn_id === request.operationId && noteRefs.has(atom.ref)
          && (atom.name === "difference" || atom.name === "change_rate") && atom.input_refs.length === 2;
        // 解读附带的回执只供后端复核。即便回执失效，也要能按正文原值单独恢复。
        if (comparison) noteCalculations.add(atom.ref);
        if (reconcile) referenced.add(atom.ref);
      }
    }
  }
  const selectedCalculations = calculations.filter((item) =>
    item.evidence.evidence_items.some((atom) => referenced.has(atom.ref) || noteCalculations.has(atom.ref)),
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
  const lineageRef = parentRefs.length ? (attributed && wantsLineage ? anchor : undefined) :
    attributed && legacyRef && refs.includes(legacyRef) &&
    usable.some(({evidence}) => evidence.inquiry_scope_role !== "reference" &&
      evidence.evidence_items?.some(atom => atom.ref === legacyRef && atom.type === "fact"))
    ? legacyRef : undefined;
  if (diagnostic && directObservation && !refs.length && !gapRefs.length)
    throw new BackendApiError(422, "请在 diagnosis 按段填所选 answer_ref，不抄数字。仅写 text 和 evidence_refs 无法交付大小或方向判断，请把能核实的关键发现改填 comparisons，每项选择 input_refs 和 measure，大小由系统核算。推测改用 investigation，关联一项正文事实。无需重查。", "ANALYSIS_REPORT_REFERENCE",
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
  const deliveryScope = inquiryDeliveryScope(targetCoverage, request.inquiryAdmission, request, messages);
  const planningGaps = [
    ...(deliveryScope.planning_gaps ?? []),
    ...batchGaps, ...sourceGaps,
    ...(fallback && target?.time.date_selection === "latest_common" && !commonRefs
      ? ["尚未在同一次查询中核实全部指标和机构的共同统计日，单项结果只能按各自的实际日期参考。"] : []),
    ...(!hasScopeNotice && unresolved?.length ? [`${unresolved.join("、")}的机构身份或权限尚无法确认，本轮仅查询已确认机构。`] : []),
    ...(request.businessSkillUnavailable && (diagnostic || topicalReport) ? [
      "业务 Skill 暂不可用，已按正式指标和查询证据作答，依赖该方法的结论待核对。",
    ] : []),
    ...(omittedDraftRefs && (!deliveryScope.required_observations?.length || topicalReport) ? [
      "原回答中有依据无法核验，已省略对应内容，仅展示可核验的数据。",
    ] : []),
  ];
  planningGaps.push(...inquiryTargetGaps(targetCoverage));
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
  let namedFields: Record<string, string> | undefined;
  if (notes?.some(note => note.investigation?.inspect?.length)) {
    restoreTurnDiscovery(request, messages);
    namedFields = catalogBindingState(request);
  }
  const bindField = (id: string) => {
    const byCode = namedFields?.["code:" + id];
    const byAlias = /^k[0-9]+$/u.test(id) ? namedFields?.[id] : undefined;
    if (byAlias && byCode && byAlias !== byCode) return null;
    return byAlias ?? byCode ?? null;
  };
  // 独立补查只否决同一坐标仍待取值的假设。它不选入正文，不补足目标，也不向用户交付数值。
  const observedElsewhere = new Set<number>();
  function inspectFields(ids: string[], evidenceRefs: string[], index: number) {
    const bindings = ids.map(bindField);
    const signed = bindings[0];
    const anchor = evidenceRefs.length === 1 ? known.get(rawRef(evidenceRefs[0] ?? "")) : undefined;
    if (bindings.length !== 1 || !signed || anchor?.type !== "fact" || !anchor.org_code || !anchor.date)
      return bindings;
    for (const {evidence} of queried) {
      if (runRefs.includes(evidence.run_ref)) continue;
      if (evidence.evidence_items?.some(atom =>
        atom.type === "fact" && atom.metric_code && namedFields?.["code:" + atom.metric_code] === signed &&
        atom.org_code === anchor.org_code && atom.date === anchor.date &&
        atom.value !== undefined && atom.value !== null && atom.value !== "")) {
        observedElsewhere.add(index);
        return [null];
      }
    }
    return bindings;
  }
  const interpretations = (diagnostic || notes?.length) && (!preview || previewComparisons) && (!fallback || recoverDraft)
    ? (notes ?? []).map(({text, purpose, evidence_refs, comparisons, followup_codes, investigation}, i) => ({
        ...(purpose ? {purpose} : investigation && !comparisons?.length
          ? {purpose:investigation.sign ? "hypothesis" as const : "follow_up" as const} : {}),
        ...(followup_codes ? {followup_codes} : {}),
        ...(investigation ? {investigation: {
          ...(investigation.decision !== undefined ? {decision: investigation.decision} : {}),
          ...(investigation.condition !== undefined ? {condition: investigation.condition} : {}),
          ...(investigation.rationale !== undefined ? {rationale: investigation.rationale} : {}),
          ...(investigation.question !== undefined ? {question: investigation.question} : {}),
          ...(investigation.approach !== undefined ? {approach: investigation.approach} : {}),
          ...(investigation.inspect ? {inspect: investigation.sign
            ? inspectFields(investigation.inspect, evidence_refs, i + 1)
            : investigation.inspect.map(bindField)} : {}),
          ...(investigation.sign ? {sign: investigation.sign} : {}),
          ...(investigation.group_by ? {group_by: investigation.group_by.map(bindField)} : {}),
          ...(investigation.contrast ? {contrast: investigation.contrast.map(bindField)} : {}),
        }} : {}),
        ...(text !== undefined ? {text: text.replace(/\{\{([^{}]+)\}\}/gu, interpretationReference)} : {}),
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
    ...deliveryScope,
    ...(target && !target.organizations.scope && target.organizations.codes.length
      ? {requested_org_codes: target.organizations.codes} : {}),
    focus_refs: reuseOnly ? focusRefs : fallbackFocus,
    ...(parentRefs.length ? {attribution_refs: parentRefs} : {}),
    ...(attributionGoal ? {attribution_goal: attributionGoal} : {}),
    ...(interpretations ? {interpretations} : {}),
    ...(!preview && lineageRef ? {lineage_ref: lineageRef} : {}),
    // 保留正文与引用的邻接关系供后端复核，简短收尾在发送时统一清空草稿。
    summary,
    fact_bindings: factBindings,
    explicit_comparison_values: true,
    ...(valueOnly ? {value_refs: refs} : {}),
    ...(diagnostic || topicalReport || filterCountOnly ? {presentation: {
      ...(filterCountOnly ? {filter_output:"count"} : {}),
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
  const short = new Map<string, string>();
  for (const [alias, ref] of aliases) if (!short.has(ref) && alias.length <= 18) short.set(ref, alias);
  function datedRef(ref: string) {
    const alias = short.get(ref);
    const atom = known.get(ref);
    const day = atom && "date" in atom ? atom.date : undefined;
    const name = attributed && atom?.type === "fact" ? atom.metric_name : undefined;
    return alias && day && isCalendarDate(day) ? alias + "（" + (name ? name + "，" : "") + day + "）" : alias;
  }
  const pairKey = (left: string, right: string) => JSON.stringify([left, right].sort());
  function paragraphHint(index: number, feedback: unknown, reported: Set<string>, delivered: boolean) {
    const issues = feedback && typeof feedback === "object"
      ? (feedback as Record<string, unknown>)[index] : undefined;
    // 只有版式无法认领，且已按正式依据独立答全时，重写整份草稿不会增加证据。
    if (delivered && Array.isArray(issues) && issues.length && issues.every((issue: unknown) =>
      issue && typeof issue === "object" && "reason" in issue && issue.reason === "binding"
    )) return "";
    const problems = !Array.isArray(issues) ? [] : issues.slice(0, 4).flatMap((issue: unknown) => {
      if (!issue || typeof issue !== "object" || !("reason" in issue)) return [];
      const candidates = "sample_refs" in issue && Array.isArray(issue.sample_refs)
        ? issue.sample_refs.flatMap(ref => typeof ref === "string" && sampleInputs.has(ref) && short.has(ref)
          ? ["{{" + short.get(ref) + "|sample_count}}"] : []).slice(0, 4) : [];
      const message = issue.reason === "quantity" || issue.reason === "sample"
        ? "数量缺少可复核依据" + (candidates.length ? "。若要说明有数机构数，请按指标和日期单独引用 " + candidates.join("、") : "")
        : issue.reason === "order" ? "比较文字与这两项原值方向相反，请保留取值并按已核实的关系作答"
        : issue.reason === "coordinate" ? "机构、指标或期间与来源不符"
        : issue.reason === "invalid_calculation" ? "所引计算未通过原值复核，请改用已签发的取值"
        : issue.reason === "calculation" ? "计算结果不能证明附带判断"
        : issue.reason === "binding" ? "附带说明缺少独立依据" : "";
      if (!message) return [];
      const inputs = "input_refs" in issue && Array.isArray(issue.input_refs)
        ? issue.input_refs.filter((ref: unknown): ref is string =>
          typeof ref === "string" && refs.includes(ref) && short.has(ref)).slice(0, 8) : [];
      // 漏比较时已有一次补齐提示，不再以相反的左右顺序重复给出同一关系。
      const names = inputs.map(ref => short.get(ref));
      const [left, right] = names;
      if (issue.reason === "order" && names.length === 2 && left && right
          && !reported.has(pairKey(left, right)) && "relation" in issue
          && typeof issue.relation === "string" && ["lt", "eq", "gt"].includes(issue.relation)) {
        reported.add(pairKey(left, right));
        return [inputs.map(datedRef).join(" 与 ") + " 原值关系为 " + issue.relation + "，" + message];
      }
      return [names.join("、") + message];
    });
    return "正文第" + index + "段" + (problems.join("，") || "有未绑定的内容") + "。";
  }
  // 同一对操作数只反馈一次，保留作者输入顺序，避免相反顺序下同时提示 lt、gt。
  function correctionHints(unbound: number[], details: Record<string, unknown>) {
    const {interpretation_issues: issues, comparison_feedback: feedback, followup_feedback: followups} = details;
    const repairs = Number(details.missing_comparison_count) > 0 ? details.comparison_repairs : undefined;
    const orders = new Map<string, {left: string; right: string; relation: string; measure: "rate" | "value"}>();
    const candidates: unknown[] = Array.isArray(repairs) ? repairs.slice(0, 8) : [];
    for (const pair of candidates) {
      if (!pair || typeof pair !== "object" || !("input_refs" in pair) || !Array.isArray(pair.input_refs)
        || pair.input_refs.length !== 2 || !("relation" in pair) || typeof pair.relation !== "string"
        || !["lt", "gt", "eq"].includes(pair.relation)) continue;
      const [left, right] = pair.input_refs.map((ref: unknown) => typeof ref === "string" ? short.get(ref) : undefined);
      const measure = "measure" in pair ? pair.measure : "value";
      if (left && right && left !== right && (measure === "value" || measure === "rate"))
        orders.set(pairKey(left, right), {left, right, relation: pair.relation, measure});
    }
    const reported = new Set<string>();
    function newRelations(left: string | undefined, right: string | undefined, measure: string, allowed: string[]) {
      if (!left || !right) return allowed;
      const key = pairKey(left, right);
      return allowed.filter(relation => {
        const axis = relation === "same" || relation === "opposite" ? "sign"
          : measure === "magnitude" ? "magnitude" : "";
        const identity = key + axis;
        if (reported.has(identity)) return false;
        reported.add(identity);
        return true;
      });
    }
    const at = (value: unknown, index: number) =>
      value && typeof value === "object" ? (value as Record<string, unknown>)[index] : undefined;
    function followupIssue(index: number) {
      const positions = at(followups, index);
      const missing = (interpretations?.[index - 1]?.followup_codes ?? []).flatMap((_, pos) =>
        Array.isArray(positions) && positions.includes(pos + 1) ? [pos + 1] : []);
      return missing.length
        ? "的 followup_codes 第" + missing.join("、") + "项缺少同批有效依据，仅更正这些项，保留其他核查对象"
        : "请独立选择所引单项事实同批仍有效的核查指标，不混写文字、判断或比较";
    }
    function investigationIssue(code: string, index: number) {
      const issues = new Set(code.slice("investigation.".length).split("+"));
      const messages: string[] = [];
      const plain = ["question", "approach", "decision", "condition", "rationale"].filter(field => issues.has(field));
      if (plain.length) messages.push("请补全或只修正 " +
        plain.map(field => "investigation." + field).join("、") +
        "，不嵌数值或引用。" +
        (issues.has("condition") || issues.has("rationale") ? "有假设时 condition 和 rationale 成对提交。" : "") +
        (issues.has("decision") ? "decision 只写希望澄清的业务选择，限160字。" : "") +
        "查法不预设答案。已有事实另用 observation 关联依据，保留原锚点");
      if (issues.has("text")) messages.push("请核对 text 中的数量、日期和引用");
      if (issues.has("sign"))
        messages.push("sign 仅可在 hypothesis 中指向单项口径明确且基期一致的正式变动");
      if (issues.has("known") || (issues.has("inspect.1") && observedElsewhere.has(index))) {
        messages.push("待查坐标在本轮已有取值，请按实际依据回答，不要另设方向");
        issues.delete("inspect.1");
      }
      const plan = interpretations?.[index - 1]?.investigation;
      const fields = (["inspect", "group_by", "contrast"] as const).flatMap(key => {
        const positions = (plan?.[key] ?? []).flatMap((_, pos) =>
          issues.has(key + "." + (pos + 1)) ? [pos + 1] : []);
        return positions.length ? ["investigation." + key + " 第" + positions.join("、") + "项"] : [];
      });
      if (fields.length) messages.push(fields.join("、") +
        "缺少独立有效的本轮目录绑定，请更正或移除相应项，保留其他内容");
      return messages.length ? " " + messages.join("。")
        : "请将事实判断单列为 observation，调查关联一项已展示事实，填写 investigation.question 和 investigation.approach 或使用本轮目录导航";
    }
    function changeIssue(index: number, coordinate: boolean) {
      const note = notes?.[index - 1];
      const values = readDraftParagraph(note?.text ?? "", rawRef, "display").refs;
      const names = [...new Set(values.map(datedRef).filter(Boolean))];
      const field = coordinate ? "机构、指标、统计日或比较期" : "方向、数值或单位";
      return "的 " + (names.length === 1 ? names[0] : "变化引用") + " 已有正式值。只核对 text 中的" +
        field + "，按签发口径展示，保留原引用";
    }
    function comparisonIssue(index: number, expression = false) {
      const results = at(feedback, index);
      const note = interpretations?.[index - 1];
      const mismatches = (note?.comparisons ?? []).flatMap((check, pos) => {
        const allowed = at(results, pos + 1);
        if (!Array.isArray(allowed)) return [];
        const [left, right] = check.input_refs.map(ref => short.get(ref));
        const order = left && right ? orders.get(pairKey(left, right)) : undefined;
        const sign = check.relation === "same" || check.relation === "opposite" || check.relation === "direction";
        // 同号修正与原值孰高分别交付。后者已在待补关系中时，不重复提示其反序。
        const choices = order && sign ? ["same", "opposite"] : ["lt", "eq", "gt", "same", "opposite", "offset"];
        const verified = choices.filter(relation => allowed.includes(relation));
        const named = check.input_refs.map(datedRef);
        const subject = "第" + (pos + 1) + "项" + (named.every(Boolean) ? "（" + named.join(" 与 ") + "）" : "");
        const distinct = newRelations(left, right, check.measure, verified);
        const repeat = "沿用同一对的已核实关系，注意本项的左右顺序";
        if (expression) return verified.length === 1
          ? [subject + (distinct.length ? " 已核实为 " + distinct[0] : repeat)] : [];
        const unlinked = check.input_refs.filter(ref => !note?.evidence_refs.includes(ref));
        const binding = unlinked.length && !verified.length
          ? "请补齐 evidence_refs 中的" + unlinked.map(ref => short.get(ref) ?? "对应引用").join("、")
          : "";
        if (order && left && right && !sign && check.measure !== "magnitude") {
          const actual = order.left === left || order.relation === "eq" ? order.relation
            : order.relation === "gt" ? "lt" : "gt";
          // 正式变化率不能按普通原值补交。引用和量纲同时有误时，一次给出可核验的修正。
          const measureFix = order.measure === "rate" && check.measure !== order.measure;
          if (measureFix || (binding && check.measure === order.measure) || verified.includes(actual)) {
            orders.delete(pairKey(left, right));
            if (binding || measureFix) {
              const basis = order.measure === "rate" ? "使用 measure=rate，关系为 " : "原值关系为 ";
              const direction = newRelations(left, right, order.measure, [actual]).length ? basis + actual : repeat;
              return [subject + [binding, direction].filter(Boolean).join("，")];
            }
          }
        }
        return [subject + (binding || (distinct.length ? "已核实为 " + distinct.join("/")
          : verified.length ? repeat : "按此口径不可比"))];
      });
      if (expression) return "的比较文字未通过核验。" + (mismatches.length ? mismatches.join("，") + "。" : "")
        + "只修正本项 text 或省略，保留已核实的 comparisons 和对应引用";
      return mismatches.length
        ? "的 comparisons 按原输入顺序，" + mismatches.join("，") + "。已核实的结果无需抄写。比较大小省略 relation 或选 order，只比方向用 change 或 rate 配合 direction。只修正错误项，保留其余关系"
        : "请对每个跨机构或跨期的指标按 comparison_groups 填 comparisons，注意负值的大小顺序。缺少可比对时按机构、统计日分段";
    }
    const bodyField = selected === input.diagnosis ? "diagnosis" : "body";
    const reasons = new Map<string, number[]>();
    const invalid: number[] = [];
    const anchors = investigationAnchors(details.report);
    for (const [i, note] of (interpretations ?? []).entries()) {
      const index = i + 1;
      if (!Array.isArray(details.invalid_interpretations) || !details.invalid_interpretations.includes(index)) continue;
      const code = at(issues, index);
      // 相同证据下重写未核实的观察没有帮助。仅当调查写错字段且原起点仍有效，
      // 才提示主模型如何重交，不将附言自动转为问题或查法。
      const [anchor] = note.evidence_refs;
      const misplaced = (code === "unverified" || code === "number") &&
        (note.purpose === "follow_up" || note.purpose === "hypothesis") && note.text?.trim() &&
        !note.investigation && !note.followup_codes?.length && !note.comparisons?.length &&
        note.evidence_refs.length === 1 && anchor && anchors.has(anchor) && known.get(anchor)?.type === "fact";
      if (code === "unverified" && !misplaced) continue;
      const originalIndex = notes?.[i]?.originalIndex ?? index;
      invalid.push(originalIndex);
      const missing = note.evidence_refs.flatMap((ref, pos) =>
        refs.includes(ref) ? [] : [short.get(ref) ?? "第" + (pos + 1) + "个引用"]);
      const reason = misplaced ?
        "的 text 不能代替调查方案。" + (code === "number" ? "请移除未核实的数字或引用。" : "") +
        "请在原项用 investigation.question 和 investigation.approach 分别说明待验证的问题与具体查法，" +
        "保留原锚点。不要预设结果，已知事实另用 observation 绑定" :
        missing.length && (!code || code === "reference") ? missing.slice(0, 4).join("、") + "不在选用的 " + bodyField + " 正文" :
        code === "unbound" ? "请将可核实的事实按引用或比较关系绑定。目录限制已独立展示，不必增加无关比较" :
        code === "citation" ? "的 text 有未绑定到本项依据的标注。只核对相应引用与附加断言，保留已核实的口径说明" :
        code === "attachment" ? "只修正 text 中缺少依据的数量、坐标或引用，保留独立核查项和原锚点" :
        code === "followup" ? followupIssue(index) :
        typeof code === "string" && code.startsWith("investigation") ? investigationIssue(code, index) :
        code === "review" ? "本项缺少独立依据。比较请单列并绑定操作数，不能用目录限制证明判断" :
        code === "change.coordinate" || code === "change.value" ? changeIssue(index, code === "change.coordinate") :
        code === "expression" ? comparisonIssue(index, true) :
        code === "comparison" ? comparisonIssue(index) :
        code === "scope" ? "请只引用所解释的机构和统计日对应的事实，其他日期仅单列参考" :
        code === "number" ? "有未核实的数字或引用。请用已签发的取值或计算引用，比较请绑定操作数。纯文字不能证明数量" : "请检查本段是否引用正文已交付的事实";
      reasons.set(reason, [...(reasons.get(reason) ?? []), originalIndex]);
    }
    // 一次纠正覆盖全部问题。段数和每段比较数量已由工具协议限制，不能截断末段字段。
    const explanation = Array.from(reasons, ([reason, indices]) => "第" + indices.join("、") + "段" + reason + "。")
      .join("");
    const pairs = Array.from(orders.values(), pair => pair.left + " 与 " + pair.right
      + (pair.measure === "rate" ? " 按 measure=rate 比较，关系为 " + pair.relation
        : " 为 " + pair.relation + "（measure=value）"));
    for (const key of orders.keys()) reported.add(key);
    const delivered = details.partial_analysis === false && details.result_completeness === "complete";
    const paragraphIssue = unbound.map(index =>
      paragraphHint(index, details.paragraph_feedback, reported, delivered)).join("");
    return {invalid, explanation, pairs, paragraphIssue};
  }
  const firstAnswer = !preview && !fallback && inquiryAnswerAttempts(messages) === 0;
  return {
    payload,
    correctionHints,
    // 后端复核耗时也要计入本轮。只剩交付时间时不再把已核验的部分退给模型。
    canCorrectAnswer: () => firstAnswer && activeRoundExecution()?.remainingMs("model") !== 0,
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
    automaticCharts: !lineageRef && explicitSelections === undefined && !prepared.length &&
      !currentTurnMessages(messages).some(message => message.role === "toolResult" && message.toolName === "analysis_chart"),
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
export function createInquiryReportPreview(onPermissionDenied?: () => void) {
  let previous:
    | {
        operationId: string;
        callSeq: number | undefined;
        backend: AskMetricRequestContext["backend"];
        context: string;
        summary: string;
        text: string;
        bodyEvidence: PreviewBodyEvidence[] | undefined;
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
      let input: Static<typeof parameters>;
      if (typeof form === "object") {
        const note = {comparisons:form.comparisons};
        if (!form.comparisons.length || !Check(parameters.properties.interpretations.items, note)) return null;
        input = {interpretations:[note],charts:[]};
      } else input = {
        ...(form === "diagnosis" || form === "report_diagnosis" ? {diagnosis: body} : {body}),
        ...(form === "report_body" || form === "report_diagnosis" ? {document_kind: "report" as const} : {}),
      };
      const { payload, refs, usable, calculationAtomRefs, automaticCharts: allowAutomaticCharts, deferTurnRead } =
        await prepareInquiryReport(input, request, {
          preview: true,
        });
      if (typeof form === "object" && (payload.attribution_goal !== "cause" ||
          !payload.attribution_refs?.length || !payload.interpretations?.length)) return null;
      const { summary, ...sources } = payload;
      const context = JSON.stringify(sources);
      // 来源、历史焦点和计算依赖变化会影响前文核验，必须回到全文。
      const prefix =
        typeof form === "string" && previous &&
        previous.operationId === request.operationId &&
        previous.callSeq === request.answerStream?.callSeq &&
        previous.backend === request.backend &&
        !payload.value_refs?.length &&
        previous.context === context &&
        summary.startsWith(previous.summary + "\n\n")
          ? previous
          : undefined;
      const tail = prefix ? summary.slice(prefix.summary.length + 2) : summary;
      // 独立章节连标题一起送验。承接前文的说明和纯标注仍要结合原段核对。
      const firstBlock = tail.split(/\n\s*\n/u).find(block => !/^ {0,3}#{1,6}[ \t]+[^\r\n]+$/u.test(block));
      const reusable = prefix?.bodyEvidence &&
        !Array.from((firstBlock ?? "").matchAll(/\{\{([^{}]+)\}\}/gu))
          .some(token => !token[1]?.endsWith("|cite")) ? undefined : prefix;
      const delta = reusable ? tail : summary;
      signal?.throwIfAborted();
      const details = await request.backend.analysisReport(
        { ...payload, summary: delta, preview: true },
        { signal },
      );
      signal?.throwIfAborted();
      if (details.kind === "analysis_report_preview" && details.status === "succeeded" &&
          (details.requires_full_summary === true || details.requires_text_check === true)) {
        previous = undefined;
        return null;
      }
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
          const waitForFinal = messages && (currentInquiryAnswerIntent(messages, request.operationId, request.inquiryAdmission).chartPreference === "none"
            || currentTurnMessages(messages).some(message => message.role === "toolResult" && message.toolName === "analysis_chart"));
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
        };
        return result;
      }
      // 响应契约异常不是正文确定性错误，留给观察器按服务失败处理。
      throw new Error("Invalid report preview response");
    } catch (error) {
      if (signal?.aborted) throw error;
      previous = undefined;
      if (error instanceof BackendApiError && [401, 403].includes(error.status)) onPermissionDenied?.();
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
    if (input.record_dates !== undefined) {
      signal?.throwIfAborted();
      const proof = recordDateEvidence((await request.turnMessages?.()) ?? [], request);
      if (!proof || Object.keys(input).length !== 1 || fallback ||
          (input.record_dates !== "list" && input.record_dates !== "range"))
        throw new BackendApiError(422, "日期答复只用于完整的记录覆盖问题，不能代替取数或混入其他结论。", "ANALYSIS_REPORT_REFERENCE");
      signal?.throwIfAborted();
      return deliverRecordDates(proof, request.operationId, input.record_dates);
    }
    const {
      payload,
      correctionHints,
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
    const ordered = !fallback && payload.required_observations?.some(goal => goal.relation === "order");
    const awaitingCorrection = ordered && canCorrectAnswer();
    const submission = fallback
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
        : ordered && !awaitingCorrection
          ? {...payload, preserve_valid_conclusions: true}
          : payload;
    function assertSigned(response: Record<string, unknown>):
      asserts response is Record<string, unknown> & {public_answer: string} {
      if (
        response.interpretation_verification === "pending" ||
        response.kind !== "business_report" ||
        response.status !== "succeeded" ||
        typeof response.public_answer !== "string" ||
        !response.public_answer.trim() ||
        !response.report ||
        typeof response.report !== "object" ||
        Array.isArray(response.report)
      ) throw new Error("INVALID_ANALYSIS_REPORT");
    }
    let details = await request.backend.analysisReport(submission, {signal});
    assertSigned(details);
    const mayCorrect = canCorrectAnswer();
    // 校验恰好用完模型时间时，只把已确认可补的必答关系交回后端签发一次。
    // 补正提示本身不能交付，权限及整轮交付时限仍由同一请求链路核对。
    if (awaitingCorrection && !mayCorrect && !signal?.aborted &&
        Number(details.missing_comparison_count) > 0 && Array.isArray(details.comparison_repairs) &&
        details.comparison_repairs.length && activeRoundExecution()?.remainingMs("delivery")) {
      details = await request.backend.analysisReport({...payload, preserve_valid_conclusions: true}, {signal});
      assertSigned(details);
    }
    // 复用当前轮的回答纠错预算。首次只提示校正问题，第二次保留核验通过的部分。
    const unbound = Array.isArray(details.unbound_paragraphs)
      ? details.unbound_paragraphs.filter((i: unknown): i is number => typeof i === "number" && Number.isSafeInteger(i) && i > 0).slice(0, 12) : [];
    if (mayCorrect) {
      const missing = payload.presentation?.profile === "diagnostic"
        && details.missing_interpretation === true && !payload.interpretations?.length;
      const {invalid, explanation, pairs, paragraphIssue} = correctionHints(unbound, details);
      const task = missing ? "请补写 interpretations。" : !invalid.length ? "" :
        "请仅修正 interpretations 第" + invalid.join("、") + "段。" + explanation;
      const relationIssue = pairs.length ? "请在 comparisons 补齐" + pairs.join("，") + "。只提交对应操作数和量，大小关系由系统核算。" : "";
      if (task || paragraphIssue) {
        throw new BackendApiError(422, paragraphIssue + task + relationIssue + "保留其他有效解读和事实。" +
          "每段用 evidence_refs 关联依据，删去无证据的数量和依赖它的推论。请重新提交修改后的 analysis_answer，无需重查。",
          "ANALYSIS_REPORT_FORMAT");
      }
      if (relationIssue) {
        throw new BackendApiError(422, relationIssue +
          "保留其他结论和独立说明，不必重新查询。", "ANALYSIS_REPORT_FORMAT");
      }
    }
    const report = details.report as Record<string, unknown>;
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
    // 纠错定位只供本轮主模型使用，最终回执不附带未交付的引用。
    for (const field of reportFeedbackKeys) delete details[field];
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
      const complete = !fallback && details.partial_analysis === false &&
        (details.claim_verification === "bound_v1" || !details.narrative_repaired);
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
      execution_turn_id: request.operationId,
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
