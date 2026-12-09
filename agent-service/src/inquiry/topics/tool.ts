import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import type { AgentHarnessTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AskMetricRequestContext } from "../../requestContext.js";
import { analysisCandidates, catalogBindingView } from "../../analysis/bindings.js";
import { BackendApiError } from "../../backendClient.js";
import type {
  DateModelValue,
  FieldResolution,
  ResolvedOrganizations,
} from "../../business-context/types.js";
import { businessDate } from "../../business-context/resolvers.js";
import { hasInputEvidence } from "../../business-context/inputEvidence.js";
import { currentTurnMessages } from "../../tools/turnContract.js";
import type { SelectedReportPlan } from "../reportFormat.js";
import {
  attributionRequestSchema,
  inquiryAttributionSource,
  currentInquiryTarget,
  inquiryDateCalendarSchema,
  readInquiryTargetSnapshot,
} from "../target.js";
import { readKnowledgePlan, type KnowledgePlan } from "./knowledge.js";
import { record, records, string, topicEvidenceView } from "./view.js";

function declined(
  code: string,
  notice: string,
  pending: string[] = [],
  fallbackTool = "metric_search/metric_query",
): AgentToolResult<unknown> {
  const body = {
    kind: "topic_selection",
    status: "not_applicable",
    code,
    notice,
    fallback: {
      tool: fallbackTool,
      pending_metric_codes: pending,
      rule: "保留已完成目标和证据，仅处理未覆盖部分；不得重做已完成主题或在路径间循环。",
    },
  };
  return { content: [{ type: "text", text: JSON.stringify(body) }], details: body };
}

async function latestCommonDate(
  request: AskMetricRequestContext,
  orgs: ResolvedOrganizations,
  codes: string[],
  pages: number,
  signal?: AbortSignal,
) {
  const sets: Set<string>[] = [];
  const size = Math.max(1, Math.floor(100 / codes.length));
  for (let offset = 0; offset < orgs.codes.length; offset += size) {
    const dates = new Set<string>();
    for (let page = 1; ; page++) {
      const result = await request.backend.dataAvailability(
        {
          dimension: "dates",
          org_codes: orgs.codes.slice(offset, offset + size),
          metric_codes: codes,
          match: "all",
          end: businessDate(),
          start: "1900-01-01",
          page,
          page_size: 50,
        },
        { signal },
      );
      result.groups.flatMap((group) => group.dates).forEach((day) => dates.add(day));
      if (!result.has_more && !result.groups.some((group) => group.has_more)) break;
      if (page >= pages) throw new Error("TOPIC_AVAILABILITY_BUDGET");
    }
    sets.push(dates);
  }
  return [...(sets[0] ?? [])]
    .filter((day) => sets.every((set) => set.has(day)))
    .sort()
    .at(-1);
}

/** 新入口只编排既有受治理查询。原有工具、目标继承和证据存储仍是唯一事实来源。 */
export function createTopicQueryTool(
  query: AgentHarnessTool<AskMetricRequestContext>,
): AgentHarnessTool<AskMetricRequestContext> {
  const parameters = Type.Object(
    {
      topic_id: Type.String({
        minLength: 1, maxLength: 128,
        description: "本轮业务知识中batch_query_enabled=true的条目ID；按标题和内容判断适用性，不编造ID。",
      }),
      scope: Type.Optional(
        Type.Union([Type.Literal("named"), Type.Literal("all_banks"), Type.Literal("inherit")], {
          description:
            "独立问题未指定机构时省略，查询账号所属机构。追问只改指标或期间用inherit；用户点名用named；明确要求整组机构比较才用all_banks。",
        }),
      ),
      org_names: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
          maxItems: 100,
          uniqueItems: true,
          description: "仅named填写本轮全部目标机构；其他范围省略。",
        }),
      ),
      scope_source: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 200,
          description:
            "报告首次用all_banks时，只摘录本轮问题中指代成员行集合的名称，如“各家银行”。保留范围限定，省略指标、查询动作和报告名称。只要求某行排名时，须保留该行为主体。",
        }),
      ),
      date: Type.String({
        minLength: 1,
        maxLength: 200,
        description:
          "近期=latest；明确年月日、月份或季度原样填写时间短语（如‘今年三季度’），由服务端解析，不把季度改成季末某一天；固定期间未变用inherit；追问同一统计日填上轮已核验的实际日，继续取最新用latest。不得将明确日期替换为latest。",
      }),
      selection: Type.Optional(Type.Literal("latest_common", {
        description: "仅当用户明确要求所有所问机构和指标同日均有值时填写，date 保留最近的时间表达。省略时用方案的默认统计日。",
      })),
      date_calendar: Type.Optional(inquiryDateCalendarSchema),
      attribution_request: attributionRequestSchema,
    },
    { additionalProperties: false },
  );
  return {
    name: "topic_query",
    label: "按分析方案批量取数",
    parameters,
    description:
      "业务分析主题批量取数，一次执行完整指标方案；方案与所需分析范围一致时优先使用，无需先逐项metric_search。明确限定指标或口径时用metric_query批量查询所需指标，不扩大范围。可用主题：" +
      "以本轮业务知识中batch_query_enabled=true的条目为可执行方案，topic_id填写其id。根据标题、内容及关联指标判断是否适用；资料不足先business_knowledge_search" +
      "。主题不替换原问题确定的具体分析范围、机构和期间。输出正式引用、同日排名、完整范围分布、实际日期、缺口及执行完成标记；正常缺数不重试。完成仅表示批量取数结束，不证明解释成立；依据已有事实回答，不因缺少理想指标重新跑整题。",
    execute: async (id, raw, update, request, invocation, context) => {
      if (request.agentRuntime && !request.agentRuntime.topicQueryEnabled)
        return declined("TOPIC_QUERY_DISABLED", "本轮主题批量查询未启用，请使用正式指标查询。");
      const input = raw as {
        topic_id: string;
        scope?: "named" | "all_banks" | "inherit";
        org_names?: string[];
        scope_source?: string;
        date: string;
        date_calendar?: DateModelValue;
        selection?: "latest_common";
        attribution_request?: boolean | string;
      };
      if (request.inquiryAdmission)
        return declined(
          "TOPIC_CONFIRMED_TARGET",
          "用户已确认的目标使用原metric_query及target_ref；主题不能覆盖可信条件。",
        );
      const named = input.org_names ?? [];
      if (input.scope === "named" ? !named.length : named.length > 0)
        return declined(
          "TOPIC_SCOPE_REQUIRED",
          "点名查询请用named填写全部机构。其他范围不填写机构列表。",
          [],
          "topic_query",
        );
      const messages = (await request.turnMessages?.()) ?? [];
      const current = currentInquiryTarget(messages, request.operationId);
      const baseline = current ?? request.inquiryTargetContext?.baseline;
      const inheritOrgs =
        input.scope === "inherit" || (!input.scope && (!!current || input.date === "inherit"));
      if (inheritOrgs && !baseline)
        return declined(
          "TOPIC_SCOPE_REQUIRED",
          "没有可沿用的机构；请按本轮问题指定机构，未指定则省略scope。",
          [],
          "topic_query",
        );
      if (input.date === "inherit" && !baseline)
        return declined("TOPIC_PERIOD_REQUIRED", "没有可继承期间，请按用户问题明确期间。");
      const currentCohort = current?.organizations.scope?.kind === "authorized_cohort";
      const inherited = inheritOrgs
        ? baseline?.organizations
        : input.scope === "all_banks" && currentCohort
          ? current.organizations
          : undefined;
      const allBanks =
        input.scope === "all_banks" || inherited?.scope?.kind === "authorized_cohort";
      const orgNames = inherited
        ? [...inherited.codes, ...(inherited.unresolved_names ?? [])]
        : input.scope === "named"
          ? named
          : [request.actor.org_code];
      const selection = allBanks
        ? { scope: "all_banks" as const }
        : { scope: "named" as const, names: orgNames };
      let topic: KnowledgePlan;
      let binding: Record<string, unknown>;
      try {
        // 每次执行按条目重新核对版本、启用状态和本次正式指标绑定。
        topic = readKnowledgePlan(await request.backend.knowledgeAnalysisPlan(input.topic_id, {
          signal: context.abortSignal,
        }), input.topic_id);
        binding = await request.backend.analysisBindMetrics(topic.metric_codes, { signal: context.abortSignal });
      } catch (cause) {
        if (!(cause instanceof BackendApiError) || (cause.status !== 404 && cause.status < 500)
          || context.abortSignal?.aborted) throw cause;
        return declined("TOPIC_NOT_AVAILABLE", "该分析方案当前不可用，请保留原目标并按正式指标自主取数。");
      }
      const items = records(binding.items);
      const matched = topic.metric_codes.flatMap(code => {
        const item = items.find(item => item.code === code && string(item.name).trim() && string(item.binding_ref).trim());
        return item ? [item] : [];
      });
      const selected = new Set(matched.map(item => item.code));
      const missing = topic.metric_codes.filter(code => !selected.has(code));
      if (!matched.length)
        return declined("TOPIC_BINDING_UNAVAILABLE", "关联指标当前不可查询，请按原目标核对正式目录。", missing);
      const version = createHash("sha256").update(JSON.stringify([
        topic.version, matched.map(item => [item.code, item.name, item.unit, item.metadata_version]),
      ])).digest("hex");
      let verifiedCohort: FieldResolution | undefined;
      if (topic.report_layout && input.scope === "all_banks" && !currentCohort) {
        const source = input.scope_source;
        if (!source)
          return declined(
            "TOPIC_SCOPE_REQUIRED",
            "请摘录本轮用户指定成员行集合的原话；用户未指定机构时省略scope。",
            [],
            "topic_query",
          );
        try {
          verifiedCohort = await request.backend.resolveOrganizationScope(
            {
              kind: "authorized_cohort",
              cohort: "rural_commercial_banks",
              sourceText: source,
              verifySourceQuestion: request.originalMessage,
            },
            { signal: context.abortSignal },
          );
        } catch (cause) {
          // 未升级的后端会拒绝新参数，不能降级为仅按权限展开全部机构。
          if (!(cause instanceof BackendApiError) || cause.status !== 422) throw cause;
        }
        if (
          !hasInputEvidence(request.originalMessage, source) ||
          verifiedCohort?.status !== "resolved" ||
          verifiedCohort.metadata?.cohort_source_verified !== true
        ) {
          const candidate = verifiedCohort?.metadata?.cohort_source_candidate;
          if (typeof candidate === "string" && request.originalMessage.includes(candidate))
            return declined("TOPIC_SCOPE_REQUIRED",
              `本轮原文中的集合名称为“${candidate}”。若用户确实要比较该集合，保留其他参数，将scope_source原样改为“${candidate}”；未指定机构则省略scope。`,
              [], "topic_query");
          return declined(
            "TOPIC_SCOPE_REQUIRED",
            "该片段未核实为成员行集合。未指定机构时省略scope；如本轮确实要求跨行排名或筛选，请先用普通问数声明实际目标和比较范围并完成所需查询，再沿用已确认范围生成报告。",
            [],
            "topic_query",
          );
        }
      }
      const reportPlan = (
        evidence: Record<string, unknown>,
        executedTarget = evidence.inquiry_target_snapshot,
      ) => {
        // 定位某行的全辖排名时，比较样本可覆盖全辖，但方案主体取自本次执行确认的目标。
        const target = allBanks ? readInquiryTargetSnapshot(executedTarget) : undefined;
        const orgCodes =
          target?.operationId === request.operationId
            ? target.organizations.codes
            : Array.isArray(evidence.org_codes)
              ? evidence.org_codes.filter(
                  (code): code is string => typeof code === "string" && !!code,
                )
              : [];
        if (!topic.report_layout || !orgCodes.length) return {};
        // 固定本次执行所选布局与真实机构，后续配置或补查不能改写已产生的快照。
        const snapshot: SelectedReportPlan = structuredClone({
          id: topic.id,
          version: topic.version,
          text: topic.text,
          report_layout: topic.report_layout,
          org_codes: orgCodes,
        });
        return {
          report_plan: snapshot,
          report_delivery:
            "使用analysis_answer.report交付：plan_id填report_plan.id，overview选取不同经营方面的关键变化，每项附本轮主体的事实或判断引用；各节引用相应指标。" +
            "sections按report_layout.sections顺序提交section_id与分析text；核查建议可写在相应sections[].recommendations，方案中的建议章节亦可用text。标题和正式事实表由系统生成；" +
            "补查沿用本方案，不替换章节或机构范围。",
        };
      };
      let namedScope: FieldResolution | undefined;
      let singleOrg = !allBanks && !inherited?.scope && orgNames.length === 1;
      if (topic.single_org_date_policy && !input.selection && !inherited && input.scope === "named" && orgNames.length > 1) {
        namedScope = await request.backend.resolveBusinessField("organization", orgNames, {signal: context.abortSignal});
        const codes = record(namedScope.value).codes;
        singleOrg = namedScope.status === "resolved" && Array.isArray(codes) && new Set(codes).size === 1;
      }
      const defaultDatePolicy = (singleOrg && topic.single_org_date_policy) || topic.date_policy;
      const datePolicy = input.selection ?? defaultDatePolicy;
      const useTargetCommon = input.selection === "latest_common" && !!request.inquiryTargetContext &&
        (!current || current.time.date_selection === "latest_common");
      const key = createHash("sha256")
        .update(
          JSON.stringify({
            topic_id: input.topic_id,
            scope: selection.scope,
            org_names: allBanks ? [] : [...orgNames].sort(),
            ...(inherited?.scope?.kind === "children_of" ? { parent: inherited.scope.parent_code } : {}),
            ...(inherited?.scope?.kind === "authorized_cohort" && inherited.scope.exclude_codes?.length
              ? { exclude_codes: [...inherited.scope.exclude_codes].sort() } : {}),
            ...(allBanks && current && !current.organizations.scope
              ? { subject_codes: current.organizations.codes }
              : {}),
            date: input.date,
            date_policy: datePolicy,
            ...(input.date_calendar ? { date_calendar: input.date_calendar } : {}),
            ...(input.date === "inherit" ? { inherited_time: baseline?.time } : {}),
            version,
          }),
        )
        .digest("hex");
      const sources = (await request.answerEvidence?.()) ?? [];
      const prior = [...currentTurnMessages(messages)]
        .reverse()
        .find(
          (message) =>
            message.role === "toolResult" &&
            message.toolName === "topic_query" &&
            !message.isError &&
            record(message.details).status === "succeeded" &&
            record(record(message.details).topic_execution).key === key &&
            record(record(message.details).topic_execution).completed === true &&
            sources.some(({ evidence }) => evidence.kind === "analysis_evidence" &&
              evidence.status === "succeeded" &&
              record(evidence).run_ref === record(message.details).run_ref),
        );
      if (prior?.role === "toolResult") {
        const receipt = record(prior.details);
        const source = sources.find(
          (source) => string(record(source.evidence).run_ref) === receipt.run_ref,
        );
        const priorExecution = record(receipt.topic_execution);
        const scope = source
          ? record(source.evidence)
          : {
              org_codes: receipt.org_codes ?? record(priorExecution.report_plan).org_codes,
            };
        const body = {
          kind: "inquiry_query_reuse",
          status: "succeeded",
          reused: true,
          no_new_evidence: true,
          run_ref: receipt.run_ref,
          evidence_ref: source?.ref,
          topic_execution: {
            ...priorExecution,
            ...reportPlan(scope, receipt.inquiry_target_snapshot),
          },
          notice:
            "完整主题已执行，本次未取数或重复注入证据；使用原事实引用组织回答。缺数是已完成查询的结果，不是重试理由。",
        };
        const attribution = current && inquiryAttributionSource(input.attribution_request, request.originalMessage);
        return {
          content: [{ type: "text", text: JSON.stringify(body) }],
          details: attribution ? {...body, inquiry_target_snapshot: current, inquiry_attribution_request: attribution} : body,
        };
      }
      catalogBindingView(request, { items: matched });
      let selectedDate: string | undefined;
      let latest = input.date === "latest" && !input.date_calendar && !request.timeOverride;
      // 先保留原文的日历范围，再决定是否按无界最近一期查找共同日。
      if (
        (input.selection || datePolicy === "common_core_snapshot") &&
        input.date !== "latest" && input.date !== "inherit" && !input.date_calendar && !request.timeOverride &&
        !/^\d{4}-\d{2}-\d{2}$/u.test(input.date)
      ) {
        const period = await request.backend.resolveBusinessField(
          "date", [input.date], { signal: context.abortSignal }, undefined,
          { business_date: businessDate(), source_question: request.originalMessage },
        );
        const value = record(period.value);
        const calendar = record(period.metadata?.source_calendar);
        latest = period.status === "resolved" &&
          (value.preset === "latest" || value.date_selection === "latest_snapshot") &&
          !records(calendar.ranges).length &&
          !(Array.isArray(calendar.unresolved) && calendar.unresolved.length > 0);
      }
      if (input.selection && (!latest || request.timeOverride))
        return declined("TOPIC_PERIOD_CONFLICT", "最近共同日需要无界的最近一期。请保留原题指定的统计期，再选择日期策略。", [], "topic_query");
      if (input.selection && missing.length)
        return declined("TOPIC_BINDING_UNAVAILABLE", "部分所需指标尚未绑定，无法核实全部指标的最近共同日。", missing);
      if (latest && (datePolicy === "common_core_snapshot" || input.selection && !useTargetCommon)) {
        const commonCodes = input.selection
          ? matched.map(item => string(item.code))
          : topic.core_metric_codes;
        if (commonCodes.some(code => !selected.has(code)))
          return declined("TOPIC_BINDING_UNAVAILABLE", "共同统计日所需的核心指标未全部绑定，请核对正式目录。", missing);
        const resolved =
          verifiedCohort ?? namedScope ??
          (allBanks
            ? await request.backend.resolveOrganizationScope(
                {
                  kind: "authorized_cohort",
                  cohort: "rural_commercial_banks",
                  ...(inherited?.scope?.kind === "authorized_cohort" &&
                  inherited.scope.exclude_codes
                    ? { exclude_codes: inherited.scope.exclude_codes }
                    : {}),
                  sourceText:
                    input.scope_source ??
                    (inheritOrgs ? baseline?.sourceQuestion : undefined) ??
                    request.originalMessage,
                },
                { signal: context.abortSignal },
              )
            : await request.backend.resolveBusinessField("organization", orgNames, {
                signal: context.abortSignal,
              }));
        const organizations = record(resolved.status === "resolved" ? resolved.value : undefined);
        if (
          !Array.isArray(organizations.codes) ||
          !organizations.codes.length ||
          !organizations.codes.every((code): code is string => typeof code === "string") ||
          !Array.isArray(organizations.names) ||
          !organizations.names.every((name): name is string => typeof name === "string") ||
          organizations.codes.length !== organizations.names.length
        )
          return declined(
            "TOPIC_SCOPE_UNRESOLVED",
            "机构尚未唯一确定，请用原目录能力核对当前目标。",
          );
        try {
          if (commonCodes.length)
            selectedDate = await latestCommonDate(
              request,
              { codes: organizations.codes, names: organizations.names },
              commonCodes,
              20,
              context.abortSignal,
            );
        } catch (cause) {
          if (context.abortSignal?.aborted) throw cause;
          if (cause instanceof BackendApiError && cause.status >= 500)
            return declined("TOPIC_AVAILABILITY_UNAVAILABLE", "主题共同日期查询暂不可用，请按原目标自主取数。");
          if (!(cause instanceof Error) || cause.message !== "TOPIC_AVAILABILITY_BUDGET")
            throw cause;
          return declined(
            "TOPIC_DATE_BUDGET",
            "共同日期覆盖超过预算；保留原目标，由默认能力定向确认期间，不猜日期。",
          );
        }
        if (!selectedDate)
          return declined(
            "TOPIC_NO_COMMON_PERIOD",
            input.selection ? "所选机构和全部指标没有可确认的共同统计日。" :
              "当前核心指标没有覆盖所选全部机构的共同统计日，主题不能静默混合日期。默认能力可保留原目标并分日期定向查询。",
          );
      }
      const metricRefs = analysisCandidates(request)
        .filter((item) => selected.has(item.code))
        .map((item) => item.binding_ref);
      const date = selectedDate ?? (input.date === "inherit" ? undefined : input.date);
      const dateInput = date
        ? {
            date,
            ...(input.date_calendar && !selectedDate ? { date_calendar: input.date_calendar } : {}),
          }
        : {};
      const targetTime =
        request.inquiryTargetContext?.time_contract !== undefined || useTargetCommon
          ? date
            ? {
                ...(useTargetCommon ? {selection: input.selection} : {}),
                time: {
                  expression: date,
                  ...(input.date_calendar && !selectedDate
                    ? { calendar: input.date_calendar }
                    : {}),
                },
              }
            : {}
          : dateInput;
      const queryInput = {
        purpose: topic.title,
        metric_refs: metricRefs,
        ...(inheritOrgs
          ? {}
          : { scope: selection.scope, ...(allBanks ? {} : { org_names: orgNames }) }),
        ...dateInput,
        method: allBanks ? "ranking" : "observe",
        ...(allBanks ? { position: "bottom", top_n: 100 } : {}),
        ...(request.inquiryTargetContext && !current
          ? {
              target_change: {
                ...(baseline && (inheritOrgs || input.date === "inherit")
                  ? {
                      mode: "update",
                      base_ref: baseline.ref,
                      ...(inheritOrgs ? {} : { organizations: { mode: "replace", ...selection } }),
                    }
                  : {
                      mode: "new",
                      organizations: { mode: "replace", ...selection },
                    }),
                topic: topic.title,
                ...targetTime,
                ...(input.attribution_request ? { attribution_request: input.attribution_request } : {}),
              },
            }
          : current && input.attribution_request
            ? {target_change: {mode: "continue", base_ref: current.ref, attribution_request: input.attribution_request}}
            : {}),
      };
      const result = await query.execute(id, queryInput, update, request, invocation, context);
      const details = record(result.details);
      if (details.kind === "inquiry_query_reuse") {
        const sources = (await request.answerEvidence?.()) ?? [];
        const source = sources.find(
          (source) => record(source.evidence).run_ref === details.run_ref,
        );
        const body = {
          ...details,
          topic_execution: {
            key,
            topic_id: topic.id,
            topic_name: topic.title,
            version,
            completed: true,
            ...reportPlan(record(source?.evidence), details.inquiry_target_snapshot),
          },
          notice: "主题所需证据已在本轮取得；复用原引用，不重复注入结果或重新取数。",
        };
        return {
          ...result,
          content: [{ type: "text", text: JSON.stringify(body) }],
          details: body,
        };
      }
      if (details.kind !== "analysis_evidence" || details.status !== "succeeded") return result;
      details.evidence_items = records(details.evidence_items).map((atom) =>
        atom.type === "fact" && selected.has(atom.metric_code) && atom.org_code && atom.date
          ? { ...atom, topic_alias: `${string(atom.org_code)}.${string(atom.metric_code)}.${string(atom.date)}` }
          : atom,
      );
      const offset = ((await request.answerEvidence?.()) ?? []).length;
      const execution = {
        key,
        topic_id: topic.id,
        topic_name: topic.title,
        source: "business_knowledge",
        date_policy: datePolicy,
        version,
        completed: true,
        requested_date: input.date,
        selected_date: selectedDate ?? null,
        completed_metric_codes: matched.map((item) => item.code),
        pending_metric_codes: missing,
        data_status: records(details.evidence_items).some((atom) => atom.type === "fact")
          ? "available_or_partial"
          : "no_data",
        no_retry_for_missing_data: true,
        ...(input.selection && selectedDate ? {
          date_notice: "该日期为全部指标共同有记录的最近统计日；若实际查询有缺项，无法确认最近的全部指标有效日。",
        } : {}),
        ...reportPlan(details),
      };
      const body = topicEvidenceView(details, `e${offset + 1}`, topic);
      body.topic_execution = execution;
      body.execution_notice =
        "主题已按匹配的正式目录执行，完成标记不证明解释成立。pending_metric_codes为未绑定指标，并非必查清单。日期与机构以原事实为准；缺数、未知比例编码和未覆盖分析原因须披露。默认工具仅处理未完成部分或额外未覆盖目标，保留已有事实，勿整体重做。";
      if (Buffer.byteLength(JSON.stringify(body)) > 64_000) {
        // 不抛弃已取得的事实；有界投影超限时保留正式来源和执行状态，定向回读而非重新取数。
        const bounded = {
          kind: details.kind,
          status: details.status,
          tables: [],
          run_ref: details.run_ref,
          evidence_ref: `e${offset + 1}`,
          topic_execution: execution,
          organizations: record(body.organizations),
          metric_dictionary: body.metric_dictionary,
          notice:
            "主题查询已完成，模型展示超过预算；用analysis_read的focus按机构编码和至多4个指标编码分页读取该run_ref，不得重新查询。",
        };
        return {
          ...result,
          content: [{ type: "text", text: JSON.stringify(bounded) }],
          details: { ...details, topic_execution: execution },
        };
      }
      return {
        ...result,
        content: [{ type: "text", text: JSON.stringify(body) }],
        details: { ...details, topic_execution: execution },
      };
    },
  };
}
