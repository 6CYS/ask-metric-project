import { topicBindingGaps } from "./queryResultStatus.js";
import { diagnosticTextSafe } from "./diagnosticEvidence.js";
import { readInquiryTargetSnapshot } from "./inquiry/target.js";
import type { ProjectedMessage } from "./sessionProjection.js";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const rows = (value: unknown) => (Array.isArray(value) ? value.filter(record) : []);
const text = (value: unknown) =>
  typeof value === "string" ? diagnosticTextSafe(value).slice(0, 320) : "";
const strings = (value: unknown) => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);

const answerSources = new Map([
  ["model_revision", "模型修订稿"], ["model_limited", "模型依据已核实部分作答"], ["system_status", "系统中断说明"],
  ["model_with_notice", "模型正文与取数未完成提示"],
  ["model", "模型原文"], ["model_rendered", "模型正文与旧版引用"],
  ["verified_partial", "已核实事实摘要"], ["system_action", "系统操作或引导"], ["system_fallback", "系统收尾"],
]);
const operations = new Map([
  ["select", "选择"], ["difference", "差集"], ["contains", "包含核对"],
  ["intersection", "交集"], ["union", "并集"], ["compare", "差异比较"],
]);
const datePolicies = new Map([
  ["exact", "指定日期"],
  ["latest_snapshot", "最新有效日"],
  ["latest_common", "最近共同日"],
  ["latest_in_range", "期间内最新"],
  ["all_in_range", "期间内全部日期"],
  ["available_in_range", "期间内有效日期"],
]);
const policy = (value: unknown) => datePolicies.get(text(value)) ?? text(value);

// 批量回执外层保存声明，取数范围和失败信息在各子项。两者都需检查脱敏标记。
function receipts(data: Record<string, unknown>): Record<string, unknown>[] {
  if (data.kind === "semantic_results") return [data, ...rows(data.results).flatMap(receipts)];
  if (data.protocol_version === 2 && record(data.state) && record(data.state.evidence))
    return [data, ...receipts(data.state.evidence)];
  return [data];
}

const queryLabels = new Map([
  ["completed", "查询完成"],
  ["partial", "查询部分完成"],
  ["failed", "查询失败"],
  ["not_executed", "未执行查询"],
]);
const interpretationLabels = new Map([
  ["model_checked", "模型已核对解读与数值的对应关系"],
  ["unconfirmed", "解读与数值的对应关系未确认"],
  ["conflict", "解读与数值存在冲突"],
  ["pending", "解读待模型核对"],
]);

export interface ReportLabels {
  query: string;
  delivery: string;
  interpretation: string;
}

// 报告工具执行成功不代表查询完整。模型核对范围限于数值关系，业务结论由人工单独复核。
function reportDelivery(data: Record<string, unknown>): ReportLabels {
  const execution = record(data.query_execution) ? data.query_execution.status : undefined;
  const verification = data.interpretation_verification;
  let delivery = "交付完整性未确认";
  if (data.answer_origin === "system_status") delivery = "分析未完成";
  else if (data.result_completeness === "empty") delivery = "缺数说明";
  else if (data.partial_analysis === true || data.result_completeness === "partial")
    delivery = "部分交付";
  else if (data.result_completeness === "complete") delivery = "完整交付";
  return {
    query: queryLabels.get(typeof execution === "string" ? execution : "") ?? "查询状态未确认",
    delivery,
    interpretation:
      interpretationLabels.get(typeof verification === "string" ? verification : "") ??
      "解读核对状态未记录",
  };
}

/** 只投影当前已复核的工具回执。旧目标、引用或基期缺失时不从自然语言猜测。 */
export function queryLogTrace(messages: ProjectedMessage[], operation: string, hasRevisions = false) {
  const conditions = new Set<string>();
  const quality = new Set<string>();
  let origin: string | undefined;
  let examples: string[] = [];
  const bases = new Set<string>();
  const plans = new Set<string>();
  const sources = new Set<string>();
  const checks = new Set<string>();
  let goal: string | undefined;
  let parent: string | undefined;
  let delivery: string | undefined;
  let reportLabels: ReportLabels | undefined;
  for (const message of messages) {
    if (message.role !== "tool" || !record(message.details)) continue;
    const parts = receipts(message.details);
    if (parts.some((part) => part.history_redacted)) return undefined;
    // 只用本次已重验的成功回执确认机构，不能用目标、失败信息或旧名称扩展访问范围。
    const verified = new Map<string, string>();
    for (const part of parts) {
      if (part.kind !== "analysis_evidence" || part.status !== "succeeded" || message.is_error)
        continue;
      const codes = part.org_codes,
        names = part.org_names;
      if (!Array.isArray(codes) || !Array.isArray(names) || codes.length !== names.length) continue;
      for (const [i, code] of codes.entries()) {
        if (typeof code === "string" && code && text(names[i])) verified.set(code, text(names[i]));
      }
    }
    for (const data of parts) {
      const target = readInquiryTargetSnapshot(data.inquiry_target_snapshot);
      const authorized =
        target &&
        !target.organizations.unresolved_names?.length &&
        target.organizations.codes.length > 0 &&
        target.organizations.codes.every((code) => verified.has(code));
      if (
        authorized &&
        target.operationId === operation &&
        data.inquiry_scope_role !== "reference"
      ) {
        const time = target.time;
        const months = time.trend_months;
        goal = [
          text(target.topic),
          target.organizations.codes.map((code) => verified.get(code)).join("、"),
          policy(time.date_selection),
          time.start,
          time.end !== time.start ? time.end : undefined,
          typeof months === "number"
            ? months + " 个月"
            : months === "latest_year"
              ? "最新有值日所在年"
              : months && "年初至今",
        ]
          .filter(Boolean)
          .join(" · ");
        parent = target.parentRef !== target.ref ? target.parentRef : undefined;
      } else if (
        authorized &&
        !goal &&
        !message.is_error &&
        message.tool === "analysis_read" &&
        data.status === "succeeded" &&
        data.inquiry_scope_role !== "reference" &&
        typeof data.inquiry_reuse_target_ref === "string"
      ) {
        // 读过来源不等于沿用目标。只有宿主核实同主题及父链后签发的关联才能补充本轮声明。
        parent = data.inquiry_reuse_target_ref;
      }
      if (data.kind === "inquiry_route_correction") quality.add("曾纠正工具选择");
      if (data.quantity_review === true) quality.add("中文数词或量词有歧义，保留原文待复核");
      if (data.final_revision === true) quality.add("连续校验未通过，已请求模型按可信事实修订");
      if (data.kind === "analysis_answer" && data.status === "ARGUMENT_ERROR" && data.error_code &&
          !data.validation_stage) quality.add("复核退修依据与原稿，排查误拦");
      if (data.validation_failure) checks.add("最终复核 · " + text(data.validation_failure));
      if (data.validation_stage === "prerequisite") quality.add("曾缺少必要依据");
      if (data.error_code === "DISCOVERY_DRAFT" || data.error_code === "ORG_CLARIFICATION_DRAFT" ||
          data.error_code === "CONVERSATION_VALUE" || data.error_code === "CONVERSATION_MARKUP")
        quality.add("曾要求修订草稿");
      const failed = data.status === "failed" || data.status === "error";
      if (message.is_error || failed || data.validation_stage || data.error_code) {
        checks.add(
          [text(message.tool), text(data.validation_stage), text(data.code ?? data.error_code)]
            .filter(Boolean)
            .join(" · "),
        );
      }
      if (message.is_error || failed) continue;
      if (data.kind === "metric_discovery_read" && data.status === "succeeded" && data.operation_id === operation &&
          data.summary_only !== true && record(data.facts) && record(data.request) && data.request.mode === "examples") {
        examples = rows(data.facts.groups).flatMap(g=>rows(g.items).map(item=>text(item.metric_name)).filter(Boolean));
      }
      if (data.kind === "analysis_evidence" && data.status === "succeeded") {
        const metrics = rows(data.metric_descriptors).map((item) =>
          [text(item.name), text(item.code)].filter(Boolean).join(" "),
        );
        conditions.add(
          [
            text(data.run_ref),
            strings(data.org_codes)
              .map((code) => verified.get(code))
              .filter(Boolean)
              .join("、"),
            metrics.join("、"),
            policy(data.date_selection),
            strings(data.actual_dates).join("、"),
          ]
            .filter(Boolean)
            .join(" · "),
        );
        for (const row of rows(data.rows)) {
          if (row.value_role === "比较基期" && text(row.date ?? row.stat_date))
            bases.add(text(row.date ?? row.stat_date));
        }
        for (const atom of rows(data.evidence_items)) {
          if (
            atom.type === "fact" &&
            (atom.role === "base" || atom.role === "比较基期") &&
            text(atom.date)
          )
            bases.add(text(atom.date));
          if (text(atom.base_date)) bases.add(text(atom.base_date));
        }
      }
      const plan = data.topic_execution;
      if (record(plan)) {
        // 旧版将未绑定和执行未完成分列，当前回执以 pending 标出未绑定指标。
        const pending = strings(plan.pending_metric_codes);
        const label = Array.isArray(plan.unbound_metric_codes) ? "尚未完成 " : "未绑定 ";
        plans.add(
          [
            text(plan.topic_name),
            text(plan.version),
            text(plan.date_policy),
            text(plan.requested_date),
            text(plan.selected_date),
            strings(plan.completed_metric_codes).join("、"),
            topicBindingGaps(data).length ? "必答未绑定 " + strings(topicBindingGaps(data)).join("、") : "",
            pending.length ? label + pending.join("、") : "",
          ]
            .filter(Boolean)
            .join(" · "),
        );
      }
      if (
        data.kind === "business_report" &&
        data.status === "succeeded" &&
        record(data.report) &&
        data.public_answer
      ) {
        origin = answerSources.get(text(data.answer_origin)) ?? "正式取数报告";
        if (data.answer_origin === "model_limited") quality.add("复核原问题覆盖和保留内容");
        const statusOnly = data.answer_origin === "system_status";
        if (statusOnly) quality.add("未生成可交付正文，复核中断原因");
        else if (hasRevisions || data.narrative_repaired === true) quality.add("核对改写前后的分析");
        const presentation = data.report.presentation;
        if (!statusOnly && (bases.size || (record(presentation) && rows(presentation.changes).length)))
          quality.add("核对比较基期、变化方向与文字解读");
        if (data.partial_analysis === true) quality.add("部分交付");
        reportLabels = reportDelivery(data);
        const labels = [reportLabels.query, reportLabels.delivery, reportLabels.interpretation];
        if (!statusOnly && hasRevisions) labels.push("正文已改写");
        else if (!statusOnly && data.narrative_repaired === true && data.result_completeness !== "empty")
          labels.push("正文已恢复");
        delivery = labels.join(" · ");
        sources.clear();
        for (const ref of strings(data.run_refs)) sources.add(ref);
        for (const section of rows(data.report.body_evidence)) {
          const refs = strings(section.evidence_refs);
          if (refs.length && typeof section.paragraph === "number")
            sources.add("第 " + section.paragraph + " 段 · " + refs.join("、"));
        }
      } else if (data.kind === "conversation_reply" && data.status === "answered") {
        reportLabels = undefined;
        delivery = data.reply_type === "clarification" ? "澄清答复" : "会话答复";
        origin = answerSources.get(text(data.answer_origin));
        if (data.partial === true || data.answer_origin === "verified_partial") quality.add("部分交付");
        if (data.answer_origin === "system_fallback") quality.add("系统收尾");
        // 仅核对明确的纯数量格式。复核提示不改写、不参与运行时准入和成功判定。
        if (examples.length && data.metric_request && typeof data.answer === "string") {
          const answer = data.answer.replaceAll("\\", "");
          if (!examples.some(name=>answer.includes(name))) quality.add("未直接使用目录示例原名，复核举例依据");
        }
        const sources = record(data.history_sources) ? data.history_sources : undefined;
        const calc = record(sources?.calculation) ? sources.calculation : undefined;
        if (calc && operations.has(text(calc.operator))) plans.add("机构集合 · " + operations.get(text(calc.operator)));
        if (data.reply_type === "organization_scope" && data.summary_only === true &&
            !data.metric_request && !sources?.membership_codes && Array.isArray(sources?.organizationScopes) &&
            calc?.operator !== "contains" && calc?.operator !== "compare") {
          const count = /^\s*(\d+)\s*(?:家(?:机构)?)?[。.]?\s*$/u.exec(text(data.answer).replaceAll("**", ""));
          if (!count) quality.add("汇总答复含额外内容，复核范围与数量");
          else if (Number(count[1]) !== sources.organizationScopes.flat().length)
            quality.add("纯数量答复与机构集合计数不一致");
        }
      } else if (data.kind === "runtime_delivery" && data.outcome === "incomplete") {
        origin = "系统收尾";
        quality.add("未完成交付");
      }
    }
  }
  return {
    goal,
    parent,
    conditions: [...conditions],
    bases: [...bases],
    plans: [...plans],
    checks: [...checks],
    ...(origin || quality.size ? {answer_quality: {origin, review: [...quality]}} : {}),
    delivery,
    ...(reportLabels ? { report_labels: reportLabels } : {}),
    sources: [...sources],
  };
}
