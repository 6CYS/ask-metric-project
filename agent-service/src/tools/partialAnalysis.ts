import {verifiedOrganizationCodes} from "../business-context/organizationResolution.js";
import {selectReportSources} from "../analysis/reportSources.js";
import type {AnalysisEvidence} from "../analysis/tools.js";
import type {InquiryEvidence} from "../inquiry/queryTools.js";
import {currentInquiryAnswerIntent, currentInquiryTarget, inquiryTargetCoverage, type InquiryTargetCoverage} from "../inquiry/target.js";
import {isInquiryCalculation} from "../inquiry/calculationTool.js";
import type {EvidenceReference} from "../answerEvidence.js";
import {Type} from "@earendil-works/pi-ai";
import type {AgentHarnessTool, AgentMessage} from "@earendil-works/pi-agent-core";
import type {AskMetricRequestContext} from "../requestContext.js";
import {BackendApiError} from "../backendClient.js";
import {composePartialBusinessReport, type OverviewEvidence} from "./businessReport.js";
import {reportSelection} from "../analysis/reportSelection.js";
import {currentTurnMessages} from "./turnContract.js";
import {businessEvidences, isCurrentAnalysisEvidence} from "../answerEvidence.js";
import {queryResultStatus} from "../queryResultStatus.js";

export const PARTIAL_ANALYSIS = "analysis_partial_present";
export const REPORT_VALIDATION_FAILURE = "已查询的数据暂未能完成交付校验，本轮分析未完成；为避免展示未经核验的数据，本次不输出数值。原查询条件已保留。";
const evidenceErrors = new Set(["ANALYSIS_REPORT_EVIDENCE", "ANALYSIS_REPORT_REFERENCE", "ANALYSIS_REPORT_SCOPE",
  "ANALYSIS_REPORT_COVERAGE", "ANALYSIS_RUN_NOT_FOUND", "ANALYSIS_FORBIDDEN"]);

export function inquiryBatchGaps(messages: readonly AgentMessage[], operationId: string): string[] {
  const failed = new Map<string, Map<string, string>>();
  for (const message of currentTurnMessages(messages)) {
    if (message.role !== "toolResult" || !["metric_query", "topic_query"].includes(message.toolName)) continue;
    for (const evidence of businessEvidences(message.details)) {
      const result = evidence as {
        status?: string; complete?: boolean; execution_turn_id?: string; query_key?: string;
        requested_metric_codes?: string[]; requested_metric_names?: string[];
        batch_metric_keys?: Record<string, string>;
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
        for (const key of Object.values(result.batch_metric_keys ?? {}))
          for (const metrics of failed.values()) metrics.delete(key);
      }
    }
  }
  const names = [...new Set([...failed.values()].flatMap(metrics => [...metrics.values()]))];
  return names.length ? [`${names.join("、")}的查询未完成，暂无法确认这些指标的结果。`] : [];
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
    ...(receipt.unavailable_target_metric_codes ?? []), ...(receipt.catalog_service_metric_codes ?? []),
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

/** 已知目标未完成查询和正式查空分别说明，不能从已交付的运行反推完整范围。 */
export function inquiryTargetGaps(coverage?: InquiryTargetCoverage): string[] {
  if (!coverage?.missing_queries.length) return [];
  const missing = coverage.missing_queries.map(({ org_name, time }) => {
    const period =
      time.date_selection === "latest_common" ? `截至${time.anchor_date}的最近共同统计日` :
      time.date_selection === "latest_snapshot"
        ? `截至${time.anchor_date}的最新可用数据`
        : (time.dates?.join("、") ??
          (time.start === time.end ? time.start : `${time.start}至${time.end}`));
    return `${org_name}（${period}）`;
  });
  return [`尚未完成${missing.join("、")}的查询，当前结果仅代表已查询部分。`];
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

/** 缺口必须进入可见正文；已在其他段落呈现的同一条说明不重复追加。 */
function appendMissingNotices(body: string, gaps: readonly string[], otherText = ""): string {
  const visible = `${body}\n${otherText}`;
  return [body, ...gaps.filter(gap => !visible.includes(gap))].filter(Boolean).join("\n\n");
}

/** 正文、刷新恢复与交付状态使用同一部分结果说明。 */
export function markPartialAnalysisReport(details: Record<string, unknown>, reason: keyof typeof notices): Record<string, unknown> {
  if (details.answer_origin === "system_status") {
    // 无可交付正文时只说明本次中断的原因。范围、明细与缺口单独展示，不展开成分析段落。
    const summary = {
      corrections_exhausted: details.validation_failure === "ANALYSIS_REPORT_SUMMARY_ONLY"
        ? "修订稿仍包含汇总范围以外的明细，未展示该稿。"
        : "修订后的业务数值或引用仍未通过核实，未展示该稿。",
      tool_budget: "已达到本轮查询次数上限，未能完成分析。",
      action_incomplete: "查询范围未能全部核实，后续分析未完成。",
      model_failure: "模型未返回可交付的正文，未能完成分析。",
      model_timeout: "模型响应超时，未能生成完整回答。",
    }[reason];
    const report = details.report as {presentation?: {scope?: string}};
    const scope = report.presentation?.scope;
    return {...details, report: {...report, summary}, public_answer: [scope, summary].filter(Boolean).join("\n\n"),
      partial_analysis: true, fallback_reason: reason};
  }
  const notice = notices[reason];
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
      gaps, partial_analysis: true, fallback_reason: reason};
  }
  const publicAnswer = appendMissingNotices([notice, body].join("\n\n"), gaps);
  const summary = appendMissingNotices([notice, report?.summary ?? body].join("\n\n"), gaps,
    report?.sections?.map(section => `${section.title}\n${section.text}`).join("\n"));
  return {...details, public_answer: publicAnswer, report: {...report, summary,
    ...(report?.body_evidence ? {body_evidence: report.body_evidence.map(item => ({...item, paragraph: item.paragraph + 1}))} : {})}, gaps,
    partial_analysis: true, fallback_reason: reason};
}

/** 宿主的有界降级动作：不让模型重写事实，仍走原生工具回执和当前身份授权。 */
export function createPartialAnalysisTool(validationFailure?: string): AgentHarnessTool<AskMetricRequestContext, typeof parameters> {
  return {name: PARTIAL_ANALYSIS, label: "交付已核验的部分分析", parameters,
    description: "内部交付动作：模型异常、纠错或调用预算用尽后，重新授权当前回合证据并呈现已有事实，明确分析未完成。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      try {
        const messages = await request.turnMessages?.() ?? [];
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
        if (request.executionFlow === "inquiry_v1" && input.reason === "model_timeout" && !emptyRun) {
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
          }
        }
        if (focused) {
          // 恢复仍核验本轮查询或追问已绑定的范围，不铺开上一轮整个经营报告。
          const gaps = [...inquiryBatchGaps(messages, request.operationId), ...inquirySourceGaps(sources)];
          const summaryOnly = request.executionFlow === "inquiry_v1" &&
            (currentInquiryAnswerIntent(messages, request.operationId).summaryOnly ?? request.inquirySummaryOnly);
          const details = await request.backend.analysisReport({
            ...focused, fallback: true, concise_incomplete: true,
            ...(summaryOnly ? {summary_only: true} : {}),
            ...(input.reason === "model_timeout" ? {fallback_summary: true} : {}),
            ...(gaps.length ? { planning_gaps: gaps } : {}),
          }, {signal: context.abortSignal});
          if (details.kind !== "business_report" || details.status !== "succeeded" || typeof details.public_answer !== "string") throw new Error("INVALID_ANALYSIS_REPORT");
          // 后端只收到已取数的运行。鉴权通过后按本轮正式回执补齐尚未完成的机构和期间。
          const target = request.executionFlow === "inquiry_v1" && input.reason === "action_incomplete" &&
            request.inquiryTargetContext && !request.inquiryAdmission
            ? currentInquiryTarget(messages, request.operationId) : undefined;
          const coverage = target && inquiryTargetCoverage(messages, target, request);
          const authorized = summaryOnly ? {
            ...details, inquiry_summary_only: true,
          } : coverage ? {
            ...details,
            target_coverage: coverage,
            gaps: [...(Array.isArray(details.gaps) ? Array.from<unknown>(details.gaps) : []), ...inquiryTargetGaps(coverage)],
          } : details;
          const partial = markPartialAnalysisReport(validationFailure
            ? {...authorized, validation_failure: validationFailure} : authorized, input.reason);
          return {content: [{type: "text", text: partial.public_answer as string}], details: partial, terminate: true};
        }
        const reports: Array<Record<string, unknown>> = [];
        // 各范围分别校验和呈现，不将不同日期、主题或机构合并计算。
        for (const item of sources) {
          if (item.evidence.kind === "business_overview") {
            const source = item.evidence as OverviewEvidence;
            const scope = await request.backend.resolveBusinessField("organization", source.org_codes, {signal: context.abortSignal});
            if (!verifiedOrganizationCodes(scope, source.org_codes) || JSON.stringify((scope.value as {codes?: string[]})?.codes) !== JSON.stringify(source.org_codes))
              throw new Error("报告机构权限已变化。");
            for (const task of source.tasks) await request.backend.getTask(task.task_id, {signal: context.abortSignal});
            reports.push(composePartialBusinessReport([source], {evidence_refs: [item.ref], summary: "",
              sections: [], metric_ids: [...new Set(source.table_rows.map(row => row.metric_id!))]}));
          } else {
            const source = item.evidence as unknown as {run_ref: string};
            // 后端按保存的run重新校验用户、会话范围与每个基础任务，不信任传入正文。
            const report = await request.backend.analysisReport({
              run_refs: [source.run_ref], summary: "", sections: [], fallback: true,
              concise_incomplete: true,
            }, {signal: context.abortSignal});
            if (report.kind !== "business_report" || report.status !== "succeeded" || typeof report.public_answer !== "string") throw new Error("INVALID_ANALYSIS_REPORT");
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
