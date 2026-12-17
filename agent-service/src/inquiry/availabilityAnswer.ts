import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AskMetricRequestContext } from "../requestContext.js";
import type { RuntimeDelivery } from "../runtime/delivery.js";
import { currentTurnMessages } from "../tools/turnContract.js";
import { completeResult, sameDateRequest } from "./availabilityReuse.js";
import { currentInquiryAnswerIntent, inquiryTargetFromMessage } from "./target.js";

type DateContext = Pick<AskMetricRequestContext, "operationId" | "inquiryTargetContext" | "inquiryAdmission" | "timeOverride">;

/** 日期并集仅能解答记录覆盖。收到数值请求、混合来源或未完成范围时仍由原取数链路交付。 */
export function recordDateEvidence(messages: readonly AgentMessage[], request: DateContext) {
  if (!request.inquiryTargetContext || request.inquiryAdmission || request.timeOverride) return;
  const turn = currentTurnMessages(messages);
  const business = turn.filter(message => message.role === "toolResult" &&
    ["metric_query", "topic_query", "analysis_read", "analysis_calculate", "metric_availability"].includes(message.toolName));
  const receipt = business.at(-1);
  if (receipt?.role !== "toolResult" || receipt.isError || receipt.toolName !== "metric_availability" ||
      !receipt.toolCallId) return;
  const target = inquiryTargetFromMessage(receipt);
  if (!target || target.operationId !== request.operationId || target.trend_window ||
      currentInquiryAnswerIntent(turn, request.operationId).attributionRequest) return;
  const data: unknown = receipt.details;
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const details = data as Record<string, unknown>;
  if (details.kind !== "data_availability" || details.execution_turn_id !== request.operationId ||
      details.record_dates_only !== true ||
      details.complete === false || details.inquiry_scope_role || details.inquiry_target ||
      details.mode !== "overview" || !details.availability_key || !details.availability_scope_key) return;
  // 模型补声明时只允许回到本轮同目标、逐项请求一致的原回执，不能将裁出的区间当作原始证据。
  let callId = receipt.toolCallId;
  let source = details;
  if (details.reused || details.no_new_evidence) {
    if (details.availability_source_key !== details.availability_key) return;
    const original = business.find(entry => {
      if (entry.role !== "toolResult" || entry.isError || entry.toolName !== "metric_availability" ||
          inquiryTargetFromMessage(entry)?.ref !== target.ref) return false;
      const item = entry.details as Record<string, unknown> | undefined;
      return item?.kind === "data_availability" && item.execution_turn_id === request.operationId &&
        item.availability_request_verified === true && !item.reused && !item.no_new_evidence &&
        !item.inquiry_scope_role && !item.inquiry_target && item.complete !== false &&
        item.availability_key === details.availability_key && item.availability_scope_key === details.availability_scope_key;
    });
    if (original?.role !== "toolResult" || !original.toolCallId) return;
    callId = original.toolCallId;
    source = original.details as Record<string, unknown>;
  }
  const result = completeResult(source);
  if (source !== details && (!result || !sameDateRequest(details.request, result.request))) return;
  const group = result?.groups[0];
  if (!result || !group || result.groups.length !== 1 || !("scope" in group) || group.scope !== "any" ||
      result.request.match !== "any") return;
  const {metric_codes: metrics, org_codes: orgs, start, end} = result.request;
  const {organizations, required_metrics: goals, time} = target;
  if (!orgs.length || !metrics?.length || !result.metric_names ||
      result.org_names.length !== orgs.length || result.metric_names.length !== metrics.length ||
      result.org_count !== orgs.length || result.metric_count !== metrics.length ||
      new Set(metrics).size !== metrics.length || new Set(orgs).size !== orgs.length ||
      organizations.scope_gap || organizations.scope_gap_org_codes?.length || organizations.unresolved_names?.length ||
      orgs.length !== organizations.codes.length || orgs.some(code => !organizations.codes.includes(code)) ||
      (time.date_selection !== "latest_snapshot" && (time.dates?.length || !start || time.start !== start || time.end !== end)) ||
      (goals?.length && (goals.length !== metrics.length || goals.some(goal => Object.keys(goal).length !== 1) ||
        metrics.some(code => !goals.some(goal => goal.metric_code === code))))) return;
  // 同一目标由子集补齐到整批，以最终完整回执交付。其他机构、期间或已执行失败不能略过。
  for (const earlier of business.slice(0, -1)) {
    if (earlier.role !== "toolResult" || earlier.toolName !== "metric_availability") return;
    const previous = inquiryTargetFromMessage(earlier);
    const raw: unknown = earlier.details;
    if (earlier.isError && !previous) continue;
    if (previous?.ref !== target.ref || previous.operationId !== request.operationId ||
        !raw || typeof raw !== "object") return;
    if (earlier.isError && "code" in raw && raw.code === "AVAILABILITY_TARGET_INCOMPLETE") continue;
    const part = completeResult(raw as Record<string, unknown>);
    const subset = part?.request.metric_codes;
    if (earlier.isError || !subset?.length || subset.some(code => !metrics.includes(code)) ||
        !sameDateRequest(part?.request, {...result.request,metric_codes:subset})) return;
  }
  return {callId, orgs, organizations:result.org_names, metrics:result.metric_names, start, end, dates:group.dates};
}

export function deliverRecordDates(
  proof: NonNullable<ReturnType<typeof recordDateEvidence>>, operationId: string, mode: "list" | "range",
) {
  const {orgs, organizations, metrics, dates, start, end} = proof;
  // 名称来自已授权的正式目录，不将其当作 Markdown 指令。
  const labels = (names: string[], unit: string) => {
    const listed = names.slice(0, 4).map(name => name.replace(/[\r\n]/gu," ").replace(/[\\`*_[\]<>|]/gu,"\\$&")).join("、");
    return names.length > 4 ? listed + "等" + names.length + unit : listed;
  };
  const scope = labels(organizations, "家机构") + "的" + labels(metrics, "项指标");
  const interval = start && end ? (start === end ? start + " 当天" : start + " 至 " + end + " 期间") : "在可查的全部历史中";
  const first = dates.at(-1);
  const detail = !dates.length ? "未查到记录"
    : dates.length === 1 ? "仅 " + first + " 有记录"
    : mode === "list" ? "有记录的日期为 " + [...dates].reverse().join("、")
    : "共有 " + dates.length + " 个记录日，最早为 " + first + "，最近为 " + dates[0];
  const limit = !dates.length
    ? (start ? "这只说明所选期间没有记录，可以再核对其他日期。" : "仅调整日期无法补足这次缺口，建议核对机构和指标口径。")
    : (metrics.length * orgs.length > 1 ? "任一项有记录就计入，同日未必齐全。" : "") + "有记录不代表数值有效。";
  const answer = scope + "，" + interval + detail + "。" + limit;
  const details: RuntimeDelivery = {
    kind:"runtime_delivery", version:1, operation_id:operationId, status:"delivered", outcome:"result",
    source_call_ids:[proof.callId], public_answer:answer, history_sources:{tasks:[], organizationScopes:[orgs]},
  };
  return {content:[{type:"text" as const, text:answer}], terminate:true, details};
}
