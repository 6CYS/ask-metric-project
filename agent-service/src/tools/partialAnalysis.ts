import {reportFeedbackKeys} from "../analysis/narrative.js";
import {selectReportSources} from "../analysis/reportSources.js";
import type {AnalysisEvidence} from "../analysis/tools.js";
import type {InquiryEvidence} from "../inquiry/queryTools.js";
import {isInquiryCalculation} from "../inquiry/calculationTool.js";
import {formalComparison, formalDifferencePeriod, publishedBasis} from "../inquiry/comparisonIdentity.js";
import {countOnlyFilter, currentInquiryAnswerIntent, currentInquiryTarget, inquiryDeliveryScope, inquiryTargetCoverage, inquiryTargetGaps, readInquiryTargetSnapshot} from "../inquiry/target.js";
import type {EvidenceReference} from "../answerEvidence.js";
import {Type} from "@earendil-works/pi-ai";
import type {AgentHarnessTool, AgentMessage} from "@earendil-works/pi-agent-core";
import type {AskMetricRequestContext} from "../requestContext.js";
import {BackendApiError} from "../backendClient.js";
import {composePartialBusinessReport, type OverviewEvidence} from "./businessReport.js";
import {reportSelection} from "../analysis/reportSelection.js";
import {currentTurnMessages} from "./turnContract.js";
import {businessEvidences, isCurrentAnalysisEvidence} from "../answerEvidence.js";
import {queryResultStatus, topicBindingGaps} from "../queryResultStatus.js";

export const PARTIAL_ANALYSIS = "analysis_partial_present";
export const REPORT_VALIDATION_FAILURE = "已查询的数据暂未能完成交付校验，本轮分析未完成；为避免展示未经核验的数据，本次不输出数值。原查询条件已保留。";
const evidenceErrors = new Set(["ANALYSIS_REPORT_EVIDENCE", "ANALYSIS_REPORT_REFERENCE", "ANALYSIS_REPORT_SCOPE",
  "ANALYSIS_REPORT_COVERAGE", "ANALYSIS_RUN_NOT_FOUND", "ANALYSIS_FORBIDDEN"]);

export function inquiryBatchGaps(messages: readonly AgentMessage[], operationId: string): string[] {
  const failed = new Map<string, Map<string, string>>();
  const unresolved = new Map<string, {scope: string; candidates: Set<string>}>();
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult" || !["metric_query", "topic_query"].includes(message.toolName)) continue;
    const details = message.details as {
      unresolved_metrics?: {term?: string; candidates?: {code?: string}[]}[];
      execution_turn_id?: string; binding_scope?: string; inquiry_scope_role?: string;
      kind?: string; status?: string; requested_metric_codes?: string[]; source_metric_codes?: string[];
      query_progress?: {requested_metric_codes?: string[]; completed_metric_codes?: string[]};
    } | undefined;
    // 复用事实与补齐用户目标是两件事。授权范围相同的独立取证不能替主目标消除歧义。
    const scopeOf = (scope: string) => JSON.stringify([scope, details?.inquiry_scope_role ?? "primary"]);
    function resolveCandidates(key: string, requested: string[], completed = requested) {
      const scope = scopeOf(key);
      for (const [id, issue] of unresolved) {
        if (issue.scope !== scope) continue;
        const selected = requested.filter(code => issue.candidates.has(code));
        if (selected.length === 1 && selected[0] && completed.includes(selected[0])) unresolved.delete(id);
      }
    }
    // 混合批次只能按整批明确请求和实际完成的交集核对，单独看子批会漏掉复用项。
    if (!message.isError && details?.execution_turn_id === operationId && details.binding_scope &&
        !details.unresolved_metrics && (details.status === "succeeded" || details.status === "partial")) {
      const progress = details.kind === "semantic_results" ? details.query_progress : undefined;
      const requested = progress?.requested_metric_codes ?? details.requested_metric_codes;
      const completed = progress?.completed_metric_codes ?? details.source_metric_codes;
      if (Array.isArray(requested) && Array.isArray(completed))
        resolveCandidates(details.binding_scope, requested, completed);
    }
    if (!message.isError && details?.execution_turn_id === operationId && details.binding_scope &&
        Array.isArray(details.unresolved_metrics)) {
      const scope = scopeOf(details.binding_scope);
      for (const issue of details.unresolved_metrics) {
        if (typeof issue?.term !== "string" || !Array.isArray(issue.candidates)) continue;
        const candidates = new Set(issue.candidates.flatMap(row => row?.code ? [row.code] : []));
        unresolved.set(JSON.stringify([scope, issue.term]), {scope, candidates});
      }
    }
    for (const evidence of businessEvidences(message.details)) {
      const result = evidence as {
        status?: string; complete?: boolean; execution_turn_id?: string; query_key?: string;
        requested_metric_codes?: string[]; requested_metric_names?: string[];
        batch_metric_keys?: Record<string, string>; binding_scope?: string; metric_descriptors?: {code: string}[];
      };
      if (result.execution_turn_id !== operationId || !result.query_key) continue;
      if (result.status === "failed") {
        const codes = result.requested_metric_codes ?? result.requested_metric_names ?? [];
        failed.set(result.query_key, new Map(codes.map((code, i) => [
          result.batch_metric_keys?.[code] ?? code, result.requested_metric_names?.[i] ?? code,
        ])));
      } else if (result.status === "succeeded" && (result.complete !== false || queryResultStatus(result).status === "completed")) {
        // 旧回执只认可完全相同的批次，新回执可逐项核销跨批重查。
        failed.delete(result.query_key);
        // 只有后续同一目标、期间和授权集合的明确选项才可关闭歧义。
        if (result.binding_scope && details?.kind !== "semantic_results" && details?.unresolved_metrics === undefined)
          resolveCandidates(result.binding_scope, result.metric_descriptors?.map(item => item.code) ?? []);
        for (const key of Object.values(result.batch_metric_keys ?? {}))
          for (const metrics of failed.values()) metrics.delete(key);
      }
    }
  }
  const names = [...new Set([...failed.values()].flatMap(metrics => [...metrics.values()]))];
  const gaps = unresolved.size ? [`本轮有${unresolved.size}项指标未能唯一绑定，相关项未查询。`] : [];
  return names.length ? [...gaps, `${names.join("、")}的查询未完成，暂无法确认这些指标的结果。`] : gaps;
}

/** 普通报告与模型失败恢复均须披露实际来源中未查询的目标。 */
export function inquirySourceGaps(sources: readonly EvidenceReference[]): string[] {
  const missing = new Set<string>();
  const gaps = new Set<string>();
  const rebound = new Set<string>();
  const checked = new Set<string>();
  const receipts = sources.filter(({evidence}) => evidence.kind === "analysis_evidence" && evidence.status === "succeeded")
    .map(({evidence}) => evidence as InquiryEvidence);
  const affected = new Set(receipts.flatMap(receipt => [
    ...topicBindingGaps(receipt), ...(receipt.unavailable_target_metric_codes ?? []), ...(receipt.catalog_service_metric_codes ?? []),
  ]));
  for (const result of receipts.reverse()) {
    if (result.unresolved_org_notice) gaps.add(result.unresolved_org_notice);
    const date = result.inquiry_date;
    const orgs = result.inquiry_scope?.codes ?? [];
    const verifiedScope = !!(result.execution_turn_id && date && orgs.length);
    const period = [date?.date_selection, date?.start, date?.end, date?.anchor_date, [...(date?.dates ?? [])].sort()];
    const coordinate = (code: string, org: string) => JSON.stringify([result.execution_turn_id, code, org, period]);
    const covered = (code: string) => verifiedScope && orgs.every(org => checked.has(coordinate(code, org)));
    // 只有旧回执缺少指标码时才沿用同轮同目标的重新绑定；不拆文案推断身份。
    const target = result.inquiry_target?.target_ref;
    const targetKey = target && result.execution_turn_id
      ? JSON.stringify([result.execution_turn_id, target, [...orgs].sort(), period]) : undefined;
    const reboundTarget = !!targetKey && rebound.has(targetKey);
    for (const [index, label] of (result.unavailable_target_metrics ?? []).entries()) {
      const code = result.unavailable_target_metric_codes?.[index];
      if (!(code ? covered(code) : reboundTarget)) missing.add(label);
    }
    for (const code of topicBindingGaps(result)) if (!covered(code)) missing.add(code);
    if (result.catalog_service_notice) {
      const codes = result.catalog_service_metric_codes ?? [];
      const pending = codes.filter(code => !covered(code));
      if (codes.length ? pending.length > 0 : !reboundTarget) {
        gaps.add(pending.length === codes.length ? result.catalog_service_notice
          : `指标目录服务暂时不可用，本轮仍未能核验${pending.join("、")}的绑定，相关数值尚未查询。`);
      }
    }
    if (targetKey) rebound.add(targetKey);
    if (!affected.size || !verifiedScope) continue;
    for (const {code} of result.metric_descriptors ?? []) {
      if (!affected.has(code)) continue;
      const tasks = result.tasks?.filter(task => task.request?.metric_codes.includes(code)) ?? [];
      // 整份回执完整，或该指标已在这些机构成功取数（含正常查空）；其他指标失败单独披露。
      for (const org of orgs) {
        const queries = tasks.filter(task => task.request?.org_codes?.includes(org));
        if (result.complete || (queries.length && queries.every(task => task.status === "succeeded" && !task.truncated)))
          checked.add(coordinate(code, org));
      }
    }
  }
  if (missing.size) gaps.add(`指标${[...missing].join("、")}的正式目录引用不可用，本轮未查这些指标。`);
  return [...gaps];
}

/** 只有本轮明确签发的空运行能在没有有效草稿引用时单独交付缺口。 */
export function emptyCurrentRun(evidence: EvidenceReference["evidence"], operationId: string): string | undefined {
  const source = evidence as Partial<AnalysisEvidence>;
  return source.kind === "analysis_evidence" && source.status === "succeeded" &&
    source.execution_turn_id === operationId && !source.inquiry_scope_role &&
    !source.rows?.length && !evidence.row_count && Array.isArray(source.evidence_items) &&
    source.evidence_items.every(atom => atom.type === "gap") ? source.run_ref : undefined;
}

/** 同一回合未解决的证据错误不能通过丢弃原请求、重新选择事实来转成成功。 */
export function hasUnresolvedReportEvidenceError(messages: readonly AgentMessage[]): boolean {
  const unresolved = new Set<string>();
  let hasEvidence = false;
  for (const message of currentTurnMessages([...messages])) {
    if (message.role !== "toolResult") continue;
    if (!hasEvidence && !message.isError && businessEvidences(message.details).some(
      evidence => evidence.kind === "analysis_evidence" && evidence.status === "succeeded")) {
      // 首次取证解决先前缺来源的前置条件；后续读取不能清除引用、范围或权限错误。
      unresolved.delete("ANALYSIS_REPORT_EVIDENCE");
      hasEvidence = true;
    }
    if (!["business_report_present", "analysis_report_present", "analysis_answer"].includes(message.toolName)) continue;
    const details = message.details as {
      kind?: string; status?: string; error_code?: string; draft_reference_error?: boolean;
    } | undefined;
    if (!message.isError && details?.kind === "business_report" && details.status === "succeeded") unresolved.clear();
    else if (details?.error_code && evidenceErrors.has(details.error_code) &&
        !(details.error_code === "ANALYSIS_REPORT_REFERENCE" && details.draft_reference_error))
      unresolved.add(details.error_code);
  }
  return unresolved.size > 0;
}
const parameters = Type.Object({reason: Type.Union([
  Type.Literal("corrections_exhausted"), Type.Literal("tool_budget"), Type.Literal("action_incomplete"),
  Type.Literal("model_failure"), Type.Literal("model_timeout"),
])}, {additionalProperties: false});
const notices = {
  corrections_exhausted: "部分分析结论未通过事实核验，已省略；其余已核实内容仍予保留。",
  tool_budget: "本轮分析达到执行次数上限，仅交付已经取得并重新核验的部分数据；原问题尚未完整分析，未完成的主题和补查不作结论。",
  action_incomplete: "本轮未能完成后续分析动作，仅交付已经取得并重新核验的部分数据；原问题尚未完整分析，未完成的主题和补查不作结论。",
  model_failure: "后续模型响应失败，未能完成分析，本轮仅交付已经取得并重新核验的部分数据；原问题尚未完整分析，未完成的主题和文字分析不作结论。",
  model_timeout: "模型响应超时，后续分析暂未完成。",
};

/** 回读时保留摘要和章节的先后顺序。只有本模块签发的前置提示可出现在范围之前。 */
export function partialReportTextMatches(
  details: Record<string, unknown>, scope: unknown, summary: string, sections: string[],
): boolean {
  if (typeof details.public_answer !== "string" || (scope !== null && scope !== undefined && typeof scope !== "string")) return false;
  const paragraphs = (text: string) => text.split("\n\n").filter(Boolean);
  const answer = paragraphs(details.public_answer);
  const body = paragraphs(summary);
  const reason = details.fallback_reason;
  const notice = Object.entries(notices).find(([key]) => key === reason)?.[1];
  if (notice && reason !== "model_timeout" && answer[0] === notice && body[0] === notice) {
    answer.shift();
    body.shift();
  }
  const prefix = paragraphs(scope ?? "");
  if (prefix.some((line, i) => answer[i] !== line)) return false;
  const rest = answer.slice(prefix.length);
  const appendix = sections.flatMap(paragraphs);
  const gaps = new Set((Array.isArray(details.gaps) ? details.gaps : []).flatMap(
    gap => typeof gap === "string" ? paragraphs(gap) : [],
  ));
  // 旧回执在摘要末尾再次补入已出现在范围中的缺口，公开正文会去重。
  if (notice && reason !== "model_timeout" && rest.length < body.length + appendix.length) {
    for (let i = body.length - 1; i >= 0 && rest.length < body.length + appendix.length; i--) {
      const current = body[i];
      if (!current || !gaps.has(current)) break;
      if (prefix.includes(current)) body.splice(i, 1);
    }
  }
  if (rest.length !== body.length + appendix.length) return false;
  // 超时、图表和缺口提示在公开正文末尾，在结构化回执中则附于摘要。
  let end = body.length;
  while (end && appendix.length) {
    const trailing = body[end - 1];
    if (!trailing || !gaps.has(trailing) || rest[end + appendix.length - 1] !== trailing) break;
    end--;
  }
  return body.slice(0, end).every((line, i) => rest[i] === line) &&
    appendix.every((line, i) => rest[end + i] === line);
}

/** 缺口必须进入可见正文；已在其他段落呈现的同一条说明不重复追加。 */
function appendMissingNotices(body: string, gaps: readonly string[], otherText = ""): string {
  const visible = `${body}\n${otherText}`;
  return [body, ...gaps.filter(gap => !visible.includes(gap))].filter(Boolean).join("\n\n");
}

/** 正文、刷新恢复与交付状态使用同一部分结果说明。 */
export function markPartialAnalysisReport(details: Record<string, unknown>, reason: keyof typeof notices): Record<string, unknown> {
  const notice = notices[reason];
  details = {...details};
  for (const field of reportFeedbackKeys) delete details[field];
  const body = details.public_answer as string;
  const report = details.report as {summary?: string; sections?: Array<{title: string; text: string}>;
    body_evidence?: Array<{paragraph: number; evidence_refs: string[]}>} | undefined;
  const alreadyExplainsTimeout = reason === "model_timeout"
    && [body, report?.summary ?? ""].some(text => text.includes("模型响应超时"));
  const gaps = [...new Set([...(alreadyExplainsTimeout ? [] : [notice]), ...(details.gaps as string[] ?? [])])];
  if (reason === "model_timeout") {
    return {...details,
      public_answer: alreadyExplainsTimeout ? body : [body, notice].filter(Boolean).join("\n\n"),
      report: {...report, summary: alreadyExplainsTimeout
        ? report?.summary ?? body
        : [report?.summary ?? body, notice].filter(Boolean).join("\n\n")},
      gaps, partial_analysis: true, result_completeness: "partial", fallback_reason: reason};
  }
  const publicAnswer = appendMissingNotices([notice, body].join("\n\n"), gaps);
  const summary = appendMissingNotices([notice, report?.summary ?? body].join("\n\n"), gaps,
    report?.sections?.map(section => `${section.title}\n${section.text}`).join("\n"));
  return {...details, public_answer: publicAnswer, report: {...report, summary,
    ...(report?.body_evidence ? {body_evidence: report.body_evidence.map(item => ({...item, paragraph: item.paragraph + 1}))} : {})}, gaps,
    partial_analysis: true, result_completeness: "partial", fallback_reason: reason};
}

/** 把本轮查询已接纳的追问坐标绑定到同一轮已取到的正式差额。 */
export function attributionFacts(
  messages: readonly AgentMessage[], sources: readonly {evidence: AnalysisEvidence}[],
  operationId: string, admitted?: ReturnType<typeof readInquiryTargetSnapshot>,
) {
  const current = sources.filter(({evidence}) =>
    isCurrentAnalysisEvidence(evidence, operationId) && evidence.inquiry_scope_role !== "reference",
  ).map(({evidence}) => ({evidence, metrics: new Map(evidence.metric_descriptors.map(metric => [metric.code, metric]))}));
  const currentFacts = current.flatMap(({evidence, metrics}) => (evidence.evidence_items ?? []).flatMap(atom => {
    if (atom.type !== "fact" || atom.value === undefined || atom.value === null) return [];
    const metric = atom.metric_code && metrics.get(atom.metric_code);
    const period = metric ? (formalComparison(metric) ?? publishedBasis(metric.value_basis))?.period : undefined;
    return [{...atom, period}];
  }));
  const refs = new Set<string>();
  const selectedChanges = new Set<string>();
  const observations = new Set<string>();
  let bound = false;
  for (const message of currentTurnMessages(messages)) {
    if (admitted || message.role !== "toolResult" || message.isError || message.toolName !== "metric_query") continue;
    const receipt = message.details as {inquiry_target_snapshot?: unknown; inquiry_attribution_anchors?: unknown} | undefined;
    if (readInquiryTargetSnapshot(receipt?.inquiry_target_snapshot)?.operationId !== operationId ||
        !Array.isArray(receipt?.inquiry_attribution_anchors)) continue;
    const coordinates: unknown[] = receipt.inquiry_attribution_anchors;
    if (coordinates.length) bound = true;
    for (const coordinate of coordinates) {
      if (!coordinate || typeof coordinate !== "object" ||
          !("metric_code" in coordinate) || typeof coordinate.metric_code !== "string" ||
          !("org_code" in coordinate) || typeof coordinate.org_code !== "string" ||
          !("date" in coordinate) || typeof coordinate.date !== "string") continue;
      const fact = currentFacts.find(atom =>
        atom.metric_code === coordinate.metric_code && atom.org_code === coordinate.org_code && atom.date === coordinate.date);
      if (!fact) continue;
      const links = current.flatMap(({evidence}) =>
        evidence.metric_descriptors.filter(metric => metric.code === fact.metric_code));
      // 追问选中的变化与血缘图父项分开。增幅是可回读的变化，但不能替代差额参与贡献计算。
      if (links.some(metric => formalComparison(metric))) selectedChanges.add(fact.ref);
      const rate = links.map(formalComparison).find(link => link?.role === "rate");
      if (!rate) {
        if (!links.some(metric => publishedBasis(metric.value_basis)?.role === "rate")) refs.add(fact.ref);
        continue;
      }
      const amounts = new Set(current.flatMap(({evidence}) => evidence.metric_descriptors.flatMap(metric => {
        const link = formalComparison(metric);
        return link?.role === "difference" && link.base === rate.base && link.period === rate.period ? [metric.code] : [];
      })));
      const candidates = currentFacts.filter(item => item.metric_code && amounts.has(item.metric_code) &&
        item.org_code === fact.org_code && item.date === fact.date && item.role !== "base");
      const [amount] = candidates;
      if (amount && candidates.length === 1) refs.add(amount.ref);
    }
  }
  // 首次直接观察没有历史父项。只认本轮明确要求的正式差额，不能用同批分项或其他期间替代。
  const target = !bound && (admitted ?? currentInquiryTarget(messages, operationId));
  if (target && target.required_metrics?.length) {
    const {time, organizations, required_metrics: required} = target;
    for (const {evidence, metrics} of current) {
      for (const fact of evidence.evidence_items ?? []) {
        const {org_code: org, date: day, metric_code: code} = fact;
        if (fact.type !== "fact" || fact.value === null || fact.value === undefined || fact.role === "base"
            || !org || !day || !code
            || !organizations.codes.includes(org) || time.start && day < time.start || time.end && day > time.end
            || time.dates?.length && !time.dates.includes(day)
            || !time.start && !time.end && day !== evidence.analysis_date) continue;
        const metric = metrics.get(code);
        if (!metric) continue;
        const formal = formalComparison(metric);
        // 只问过原值也可以继续分析。原值只能限定本轮对象和日期，不能用作差额或贡献依据。
        const [goal] = required;
        if (required.length === 1 && goal?.metric_code === code && organizations.codes.length === 1
            && !organizations.scope && !formal && !publishedBasis(metric.value_basis)
            && !goal.comparisons && !goal.relation && !goal.ranking && evidence.org_codes?.includes(org)
            && evidence.execution_turn_id === operationId && day === evidence.analysis_date)
          observations.add(fact.ref);
        const period = formalDifferencePeriod(metric.value_basis ?? undefined);
        const direct = period && (!metric.comparison_period || metric.comparison_period === period)
          && (!metric.analysis_hint?.comparison || metric.analysis_hint.comparison === period)
          && (!metric.analysis_hint?.comparison_role || metric.analysis_hint.comparison_role === "difference");
        if (required.some(goal => (!goal.org_codes || goal.org_codes.includes(org))
            && (goal.metric_code === code && direct && !goal.comparisons?.length ||
                formal?.role === "difference" && formal.base === goal.metric_code &&
                goal.comparisons?.includes(formal.period) && goal.comparison_role !== "rate" &&
                goal.comparison_basis !== "period_values"))) {
          refs.add(fact.ref);
          // 首次追因也须展示明确要求的正式变化，不能只交付辅助分项。
          if (formal?.role === "difference") selectedChanges.add(fact.ref);
        }
      }
    }
  }
  return {
    parentRefs: [...refs], selectedChanges: [...selectedChanges],
    observation: !refs.size && observations.size === 1 ? [...observations][0] : undefined,
    currentFacts: new Map(currentFacts.map(fact => [fact.ref, fact])),
  };
}

/** 宿主的有界降级动作：不让模型重写事实，仍走原生工具回执和当前身份授权。 */
export function createPartialAnalysisTool(): AgentHarnessTool<AskMetricRequestContext, typeof parameters> {
  return {name: PARTIAL_ANALYSIS, label: "交付已核验的部分分析", parameters,
    description: "内部交付动作：模型异常、纠错或调用预算用尽后，重新授权当前回合证据并呈现已有事实，明确分析未完成。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      try {
        const messages = await request.turnMessages?.() ?? [];
        const intent = currentInquiryAnswerIntent(messages, request.operationId, request.inquiryAdmission);
        if (hasUnresolvedReportEvidenceError(messages)) throw new Error("REPORT_EVIDENCE_UNRESOLVED");
        const emptyRun = currentTurnMessages(messages).flatMap(message => {
          if (message.role !== "toolResult" || message.toolName !== "analysis_answer") return [];
          const ref = (message.details as {empty_draft_run_ref?: unknown} | undefined)?.empty_draft_run_ref;
          return typeof ref === "string" ? [ref] : [];
        }).at(-1);
        const turnEvidence = await request.answerEvidence?.() ?? [];
        const sources = turnEvidence.filter(item => item.evidence.status === "succeeded"
          && (!emptyRun || emptyCurrentRun(item.evidence, request.operationId) === emptyRun)
          && ["business_overview", "analysis_evidence"].includes(item.evidence.kind)
          && (request.executionFlow !== "inquiry_v1" || item.evidence.kind === "analysis_evidence"
            && isCurrentAnalysisEvidence(item.evidence, request.operationId)));
        if (!sources.length) throw new Error("本轮没有可交付的分析证据。");
        const notice = notices[input.reason];
        const runRefs = [...new Set(sources.flatMap(item => "run_ref" in item.evidence && typeof item.evidence.run_ref === "string"
          ? [item.evidence.run_ref] : []))];
        let focused = request.executionFlow === "inquiry_v1"
          ? {run_refs: selectReportSources(sources.filter((item): item is EvidenceReference & {evidence: AnalysisEvidence} => item.evidence.kind === "analysis_evidence"), request.operationId).runRefs, summary: "", sections: []}
          : sources.every(item => item.evidence.kind === "analysis_evidence") ? reportSelection(request, runRefs) : undefined;
        let attributionRefs: string[] = [];
        if (request.executionFlow === "inquiry_v1" && ["model_timeout", "model_failure"].includes(input.reason) && !emptyRun) {
          const available = turnEvidence.filter((item): item is EvidenceReference & {evidence: AnalysisEvidence} =>
            item.evidence.kind === "analysis_evidence" && item.evidence.status === "succeeded");
          const main = selectReportSources(available, request.operationId);
          const calculations = turnEvidence.map(item => item.evidence).filter(isInquiryCalculation)
            .filter(item => item.execution_turn_id === request.operationId &&
              item.run_refs.some(ref => main.runRefs.includes(ref)) &&
              item.run_refs.every(ref => available.some(source => source.evidence.run_ref === ref)));
          if (calculations.length) {
            // 已绑定的计算可带入它明确使用的历史输入；主查询仍保留本轮完整事实。
            const outputs = calculations.flatMap(item => item.evidence_items);
            const selection = selectReportSources(available, request.operationId, new Set(outputs.flatMap(atom => atom.input_refs)));
            const mainFacts = main.sources.flatMap(item => item.evidence.evidence_items?.filter(atom => atom.type === "fact").map(atom => atom.ref) ?? []);
            focused = {summary: "", sections: [], run_refs: selection.runRefs, context_run_refs: selection.contextRunRefs,
              focus_refs: [...new Set([...mainFacts, ...outputs.map(atom => atom.ref)])],
              calculation_refs: [...new Map(calculations.map(item => [item.calculation_ref.calculation_id, item.calculation_ref])).values()]};
          } else if (focused && !("focus_refs" in focused) &&
              intent.attributionRequest) {
            // 只把同一机构、同一观察日的本轮主查询交给后端复核，不能混入历史输入或参考范围。
            const target = intent.attributionTarget ?? currentInquiryTarget(messages, request.operationId);
            if (target && target.organizations.codes.length === 1 && target.time.date_selection === "exact" &&
                target.time.start && target.time.start === target.time.end && available.every(({evidence}) =>
                  evidence.execution_turn_id === request.operationId && evidence.scope_id === request.operationId &&
                  !evidence.inquiry_scope_role && evidence.org_codes?.length === 1 &&
                  evidence.org_codes[0] === target.organizations.codes[0] && evidence.analysis_date === target.time.start)) {
              const {parentRefs, currentFacts} = attributionFacts(messages, available, request.operationId, intent.attributionTarget);
              if ([...currentFacts.values()].every(fact => fact.org_code === target.organizations.codes[0] &&
                  fact.date === target.time.start)) attributionRefs = parentRefs;
            }
          }
        }
        if (focused) {
          // 恢复仍核验本轮查询或追问已绑定的范围，不铺开上一轮整个经营报告。
          const inquiry = request.executionFlow === "inquiry_v1";
          const target = inquiry && !request.inquiryAdmission
            ? currentInquiryTarget(messages, request.operationId) : undefined;
          const coverage = target && inquiryTargetCoverage(messages, target);
          const deliveryScope = inquiry ? inquiryDeliveryScope(coverage, request.inquiryAdmission, request, messages) : undefined;
          const gaps = [
            ...(deliveryScope?.planning_gaps ?? []),
            ...inquiryBatchGaps(messages, request.operationId), ...inquirySourceGaps(sources),
            ...inquiryTargetGaps(coverage),
          ];
          if (target?.organizations.unresolved_names?.length && !sources.some(source =>
            (source.evidence as InquiryEvidence).unresolved_org_notice))
            gaps.push("部分目标机构尚未核实身份或权限，仅展示已确认机构。");
          const details = await request.backend.analysisReport({
            ...focused, fallback: true, concise_incomplete: true,
            ...(countOnlyFilter(messages,request.operationId) ? {presentation:{filter_output:"count"}} : {}),
            ...deliveryScope,
            ...(attributionRefs.length ? {attribution_refs: attributionRefs} : {}),
            ...(inquiry && intent.attributionGoal ? {attribution_goal: intent.attributionGoal} : {}),
            ...(input.reason === "model_timeout" ? {fallback_summary: true} : {}),
            ...(gaps.length ? { planning_gaps: gaps } : {}),
          }, {signal: context.abortSignal});
          if (details.interpretation_verification === "pending" || details.kind !== "business_report" || details.status !== "succeeded" || typeof details.public_answer !== "string") throw new Error("INVALID_ANALYSIS_REPORT");
          const partial = markPartialAnalysisReport({...details, execution_turn_id: request.operationId}, input.reason);
          return {content: [{type: "text", text: partial.public_answer as string}], details: partial, terminate: true};
        }
        const reports: Array<Record<string, unknown>> = [];
        // 各范围分别校验和呈现，不将不同日期、主题或机构合并计算。
        for (const item of sources) {
          if (item.evidence.kind === "business_overview") {
            const source = item.evidence as OverviewEvidence;
            const scope = await request.backend.resolveBusinessField("organization", source.org_codes, {signal: context.abortSignal});
            if (scope.status !== "resolved" || JSON.stringify((scope.value as {codes?: string[]})?.codes) !== JSON.stringify(source.org_codes))
              throw new Error("报告机构权限已变化。");
            for (const task of source.tasks) await request.backend.getTask(task.task_id, {signal: context.abortSignal});
            reports.push(composePartialBusinessReport([source], {evidence_refs: [item.ref], summary: "",
              sections: [], metric_ids: [...new Set(source.table_rows.map(row => row.metric_id!))]}));
          } else {
            const source = item.evidence as unknown as {run_ref: string};
            // 后端按保存的run重新校验用户、会话范围与每个基础任务，不信任传入正文。
            const report = await request.backend.analysisReport({
              run_refs: [source.run_ref], summary: "", sections: [], fallback: true,
              ...(countOnlyFilter(messages,request.operationId) ? {presentation:{filter_output:"count"}} : {}),
              concise_incomplete: true,
            }, {signal: context.abortSignal});
            if (report.interpretation_verification === "pending" || report.kind !== "business_report" || report.status !== "succeeded" || typeof report.public_answer !== "string") throw new Error("INVALID_ANALYSIS_REPORT");
            reports.push(report);
          }
        }
        const rows = reports.flatMap(report => (report.rows as Array<Record<string, unknown>>).map(row => ({...row,
          org_name: row.org_name ?? report.org_name,
          stat_date: row.stat_date ?? report.analysis_date,
        })));
        // 后续规划失败不能抹去先前已核验的判断；正文与正常报告使用相同展示契约。
        const reportBodies = reports.map(report => (report.report ?? {summary: report.public_answer}) as {summary?: string;
          sections?: Array<{title: string; text: string}>; plans?: unknown[];
          presentation?: {scope?: string; source_notices?: string[]; limitations?: string[]}});
        const scopes = [...new Set(reportBodies.map(report => report.presentation?.scope).filter((scope): scope is string => !!scope))];
        const scope = scopes.length === 1 ? scopes[0]! : "";
        const gaps = [...new Set([notice, ...reports.flatMap(report => report.gaps as string[] ?? []),
          ...sources.flatMap(item => item.evidence.kind === "business_overview"
            ? (item.evidence as OverviewEvidence).followup_candidates?.map(candidate => `尚未完成补查：${candidate.reason}`) ?? [] : [])])];
        // 单一范围用顶部元信息承载日期；不同范围分别保留上下文，避免去重后混淆时点或主题。
        const body = appendMissingNotices([notice, ...reportBodies.flatMap(report => [scopes.length > 1 ? report.presentation?.scope : undefined,
          report.summary, ...report.sections?.map(section => `${section.title ? `**${section.title}**\n\n` : ""}${section.text}`) ?? []])
        ].filter(Boolean).join("\n\n"), gaps);
        const details = {kind: "business_report", status: "succeeded", delivery: "business_evidence_v1",
          answer_policy: "verified_report_v1", partial_analysis: true, fallback_reason: input.reason,
          public_answer: [scope, body].filter(Boolean).join("\n\n"),
          columns: [...new Set(["org_name", "stat_date", ...reports.flatMap(report => report.columns as string[])])],
          org_codes: [...new Set(reports.flatMap(report => report.org_codes as string[]))],
          rows, row_count: rows.length, tasks: reports.flatMap(report => report.tasks as unknown[]),
          gaps,
          report: {summary: body, sections: [], plans: reportBodies.flatMap(report => report.plans ?? []),
            evidence_refs: sources.map(item => item.ref),
            presentation: {version: 1, body_mode: "narrative", layout: ["summary", "analysis", "data"],
              scope,
              source_notices: [...new Set(reportBodies.flatMap(report => report.presentation?.source_notices ?? []))],
              limitations: [...new Set(reportBodies.flatMap(report => report.presentation?.limitations ?? []))]}},
          source_reports: reports};
        return {content: [{type: "text" as const, text: details.public_answer}], details, terminate: true};
      } catch (error) {
        if (context.abortSignal?.aborted) throw error;
        const denied = error instanceof BackendApiError && [401, 403].includes(error.status);
        if (request.executionFlow === "inquiry_v1" && denied) throw error;
        const text = denied ? error.message : REPORT_VALIDATION_FAILURE;
        return {content: [{type: "text" as const, text}], details: {kind: "business_report", status: "failed",
          delivery: "business_evidence_v1", public_answer: text, retryable: false,
          ...(denied ? {error_code: error.code ?? (error.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN")}
            : request.executionFlow === "inquiry_v1" && error instanceof BackendApiError
              ? {error_code: error.code ?? "BACKEND_ERROR"} : {})}, terminate: true};
      }
    }};
}
