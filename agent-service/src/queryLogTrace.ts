import { diagnosticTextSafe } from "./diagnosticEvidence.js";
import { readInquiryTargetSnapshot } from "./inquiry/target.js";
import type { ProjectedMessage } from "./sessionProjection.js";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const rows = (value: unknown) => (Array.isArray(value) ? value.filter(record) : []);
const text = (value: unknown) =>
  typeof value === "string" ? diagnosticTextSafe(value).slice(0, 320) : "";
const strings = (value: unknown) => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);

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

/** 只投影当前已复核的工具回执。旧目标、引用或基期缺失时不从自然语言猜测。 */
export function queryLogTrace(messages: ProjectedMessage[], operation: string) {
  const conditions = new Set<string>();
  const bases = new Set<string>();
  const plans = new Set<string>();
  const sources = new Set<string>();
  const checks = new Set<string>();
  let goal: string | undefined;
  let parent: string | undefined;
  let delivery: string | undefined;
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
        goal = [
          text(target.topic),
          target.organizations.codes.map((code) => verified.get(code)).join("、"),
          policy(time.date_selection),
          time.start,
          time.end !== time.start ? time.end : undefined,
          target.trend_window === "year_to_date"
            ? "年初至今"
            : target.trend_window
              ? target.trend_window + " 个月"
              : undefined,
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
      const failed = data.status === "failed" || data.status === "error";
      if (message.is_error || failed || data.validation_stage || data.error_code) {
        checks.add(
          [text(message.tool), text(data.validation_stage), text(data.code ?? data.error_code)]
            .filter(Boolean)
            .join(" · "),
        );
      }
      if (message.is_error || failed) continue;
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
      if (record(plan) && plan.completed === true)
        plans.add(
          [
            text(plan.topic_name),
            text(plan.version),
            text(plan.date_policy),
            text(plan.requested_date),
            text(plan.selected_date),
            strings(plan.completed_metric_codes).join("、"),
          ]
            .filter(Boolean)
            .join(" · "),
        );
      if (data.status === "succeeded" && record(data.report) && data.public_answer) {
        delivery = data.narrative_repaired ? "核验后恢复的报告" : "已核验报告";
        sources.clear();
        for (const ref of strings(data.run_refs)) sources.add(ref);
        for (const section of rows(data.report.body_evidence)) {
          const refs = strings(section.evidence_refs);
          if (refs.length && typeof section.paragraph === "number")
            sources.add("第 " + section.paragraph + " 段 · " + refs.join("、"));
        }
      } else if (data.kind === "conversation_reply" && data.status === "answered") {
        delivery = data.reply_type === "clarification" ? "澄清答复" : "会话答复";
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
    delivery,
    sources: [...sources],
  };
}
