import { isDeepStrictEqual } from "node:util";
import type { AgentHarnessTool, AgentMessage } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import type { AskMetricRequestContext } from "../requestContext.js";
import { BackendApiError } from "../backendClient.js";
import { currentTurnMessages, type EvidenceReference } from "../answerEvidence.js";
import type { AnalysisEvidence } from "../analysis/tools.js";
import {
  currentInquiryAnswerIntent,
  currentInquiryTarget,
  inquiryTargetCoverage,
} from "./target.js";

const term = Type.String({ minLength: 1, maxLength: 200 });
const setId = Type.String({ pattern: "^c[1-9][0-9]?$" });
const fields = {
  parents: Type.Optional(
    Type.Array(setId, {
      maxItems: 8,
      uniqueItems: true,
      description: '沿用先前筛选的完整命中组，如 ["c1"]；多个取交集，再在交集内计算。',
    }),
  ),
  day: Type.Optional(
    Type.String({
      pattern: "^\\d{4}-\\d{2}-\\d{2}$",
      description: "所选指标多日时指定共同统计日。",
    }),
  ),
  metrics: Type.Optional(
    Type.Array(term, {
      maxItems: 8,
      uniqueItems: true,
      description:
        "额外展示和统计的列。列用原指标完整名称或编码，或本次派生列 ratio1、ratio2 等。仅选必需且同日可比的列。",
    }),
  ),
  ratios: Type.Optional(
    Type.Array(
      Type.Object({ numerator: term, denominator: term }, { additionalProperties: false }),
      {
        maxItems: 4,
        description: "各机构同日金额相除，按顺序生成 ratio1 等，测算不当作正式指标。",
      },
    ),
  ),
  criteria: Type.Optional(
    Type.Array(
      Type.Object(
        {
          metric: term,
          basis: Type.Union(
            ["median", "mean", "zero", "percentile", "rank", "low_fence", "high_fence"].map((v) =>
              Type.Literal(v),
            ),
            {
              description:
                "按原值与中位数、均值、零、百分位点、四分位距1.5倍上下界比较。rank 比较降序名次，前10名用 lte 10。",
            },
          ),
          operator: Type.Union(["lt", "lte", "gt", "gte"].map((v) => Type.Literal(v))),
          cutoff: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 100,
              description: "仅 rank 和 percentile 填名次或百分位点。",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      { maxItems: 10, description: "默认所有条件同时满足。例：规模低于中位数用 median + lt。" },
    ),
  ),
  min_pass: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 10, description: "至少满足几项，任一满足填1。" }),
  ),
  order_by: Type.Optional(term),
  direction: Type.Optional(
    Type.Union([Type.Literal("asc"), Type.Literal("desc")], {
      description: "只控制命中组内展示排序，默认降序。",
    }),
  ),
  group_by: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 200,
      description: "命中组再按该列中位数二分比较；省略则比较命中组和其余可比机构。",
    }),
  ),
  offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 99 })),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 20,
      description: "只限制展示行数，不限制计算范围，默认8。",
    }),
  ),
};
const parameters = Type.Object(
  {
    sources: Type.Array(Type.String({ pattern: "^e[1-9][0-9]*$" }), {
      minItems: 1,
      maxItems: 12,
      uniqueItems: true,
      description: '本轮同一机构总体的 observe 或主题证据编号，例如 ["e1","e2"]，不带 .v 后缀。',
    }),
    ...fields,
  },
  { additionalProperties: false },
);
const planSchema = Type.Object(
  { set_id: setId, run_refs: Type.Array(term, { minItems: 1, maxItems: 12 }), ...fields },
  { additionalProperties: false },
);
const fingerprint = Type.String({ pattern: "^[a-f0-9]{64}$" });
const count = Type.Integer({ minimum: 0, maximum: 100 });
const section = Type.Array(Type.Object({ ref: Type.String(), text: Type.String() }), {
  maxItems: 24,
});
const viewSchema = Type.Object(
  {
    kind: Type.Literal("analysis_cohort"),
    status: Type.Literal("succeeded"),
    set_id: setId,
    day: Type.String(),
    summary: Type.String(),
    population_count: count,
    pool_count: count,
    comparable_count: count,
    excluded_missing_count: count,
    matched_count: count,
    has_more: Type.Boolean(),
    fingerprint,
    statistics: section,
    groups: section,
    rows: Type.Array(Type.Object({
      ref: Type.String(), text: Type.String(), rank_context: Type.Optional(Type.String()),
    }), { maxItems: 20 }),
  },
  { additionalProperties: false },
);
const receiptSchema = Type.Object({
  kind: Type.Literal("cohort_result"),
  status: Type.Literal("succeeded"),
  execution_turn_id: Type.String(),
  plan: planSchema,
  fingerprint,
  refs: Type.Array(Type.String(), { minItems: 1, maxItems: 48 }),
});
type Receipt = Static<typeof receiptSchema>;

function invalid(detail: string): never {
  throw new BackendApiError(422, detail, "COHORT_SCOPE");
}

/** c 引用仅在本轮存在。工具回执保留重算计划和指纹，不接受模型提供名单或数值。 */
export function turnCohorts(
  messages: AgentMessage[],
  operationId: string,
  sources: EvidenceReference[],
) {
  const runs = new Set(
    sources.flatMap(({ evidence }) =>
      evidence.kind === "analysis_evidence" && evidence.status === "succeeded"
        ? [(evidence as AnalysisEvidence).run_ref]
        : [],
    ),
  );
  const available = new Map<string, Receipt>();
  for (const m of currentTurnMessages(messages)) {
    if (m.role !== "toolResult" || m.toolName !== "analysis_cohort" || m.isError) continue;
    const r: unknown = m.details;
    if (
      Check(receiptSchema, r) &&
      r.execution_turn_id === operationId &&
      r.plan.run_refs.every((ref) => runs.has(ref)) &&
      (r.plan.parents ?? []).every((id) => available.has(id))
    ) {
      if (available.has(r.plan.set_id)) invalid("重复的集合编号，请重新分析。");
      available.set(r.plan.set_id, r);
    }
  }
  return available;
}

export function cohortDependencies(available: Map<string, Receipt>, selected: string[]): Receipt[] {
  const required = new Set(selected);
  for (const key of required) {
    const entry = available.get(key);
    if (!entry) invalid("请先取得本轮集合，追问先 analysis_read 重新授权原始观测。");
    for (const parent of entry.plan.parents ?? []) required.add(parent);
  }
  return [...available.values()].filter((r) => required.has(r.plan.set_id));
}

export function createCohortTool(): AgentHarnessTool<AskMetricRequestContext, typeof parameters> {
  return {
    name: "analysis_cohort",
    label: "机构集合分析",
    parameters,
    description:
      "针对多家机构的完整观测按列统计、批量测算、相对筛选、排名或分组。先取数再调查。自选比较标准使用 criteria。仅排序时用 order_by。可选用 {{c1}} 展开口径及总数，{{c1.r1}} 引用完整命中行，统计与组间比较用 s、g 引用。用户指定的明确筛选和正式排名仍用 metric_query。",
    execute: async (id, input, _update, request, _invocation, context) => {
      try {
        if (request.inquiryAdmission) invalid("已确认的取数条件不可替换为自主筛选。");
        const messages = (await request.turnMessages?.()) ?? [];
        const target = currentInquiryTarget(messages, request.operationId);
        const coverage = target && inquiryTargetCoverage(messages, target, request);
        const common =
          coverage?.common_run_refs ??
          (coverage?.common_run_ref ? [coverage.common_run_ref] : undefined);
        const available = ((await request.answerEvidence?.()) ?? []).filter((item) => {
          const source = item.evidence as AnalysisEvidence;
          return (
            source.kind === "analysis_evidence" &&
            source.status === "succeeded" &&
            source.org_codes.length > 1 &&
            (!common || common.includes(source.run_ref))
          );
        });
        const { sources, ...options } = input;
        const runs = sources.map((ref) => {
          const item = available.find((e) => e.ref === ref);
          if (!item) invalid("请用本轮多机构成功观测的 e 编号，不能引用未取数或跨轮资料。");
          return (item.evidence as AnalysisEvidence).run_ref;
        });
        const previous = turnCohorts(messages, request.operationId, available);
        const parents = cohortDependencies(previous, input.parents ?? []);
        const calls = currentTurnMessages(messages).flatMap((m) =>
          m.role === "assistant"
            ? m.content
                .filter((b) => b.type === "toolCall" && b.name === "analysis_cohort")
                .map((b) => (b.type === "toolCall" ? b.id : ""))
            : [],
        );
        const number = Math.max(
          calls.indexOf(id) + 1,
          1,
          ...[...previous.keys()].map((key) => Number(key.slice(1)) + 1),
        );
        const set_id = "c" + number;
        if (previous.has(set_id) || parents.length >= 8)
          invalid("请使用已有集合回执或精简调查步骤。");
        const plan = { ...options, set_id, run_refs: [...new Set(runs)] };
        // 仅复用本轮同一批已授权运行的完全相同分析，含日期、父集合、排序与分页。
        // 重复的零命中同样是已取得的证据。报告仍按原计划重新鉴权、复算。
        const duplicate = [...previous.values()].find((r) =>
          isDeepStrictEqual({ ...r.plan, set_id }, plan),
        );
        if (duplicate) {
          const reuse = {
            kind: "cohort_reuse",
            status: "succeeded",
            no_new_evidence: true,
            set_id: duplicate.plan.set_id,
            refs: duplicate.refs,
            execution_turn_id: request.operationId,
          };
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ...reuse,
                  notice:
                    "相同来源和条件已有结果，沿用原集合编号。此次未产生新数据。",
                }),
              },
            ],
            details: reuse,
          };
        }
        const conversation_id = await request.commands.getConversationId();
        if (!conversation_id) invalid("请先取得当前会话的实际观测。");
        const view: unknown = await request.backend.analysisCohort(
          {
            conversation_id,
            plans: [...parents.map((r) => r.plan), plan],
          },
          { signal: context.abortSignal },
        );
        if (
          !Check(viewSchema, view) ||
          view.set_id !== set_id ||
          view.population_count < view.pool_count ||
          view.pool_count !== view.comparable_count + view.excluded_missing_count ||
          view.matched_count > view.comparable_count ||
          view.rows.length > view.matched_count
        )
          throw new Error("INVALID_COHORT_VIEW");
        const summaryOnly =
          currentInquiryAnswerIntent(messages, request.operationId).summaryOnly ??
          request.inquirySummaryOnly;
        const { fingerprint: hash, ...model } = view;
        if (summaryOnly) model.rows = [];
        const refs = [
          set_id,
          ...[...model.rows, ...model.groups, ...model.statistics].map((row) => row.ref),
        ];
        if (
          new Set(refs).size !== refs.length ||
          refs
            .slice(1)
            .some(
              (ref) =>
                !ref.startsWith(set_id + ".") ||
                !/^[rgs][1-9][0-9]*$/u.test(ref.slice(set_id.length + 1)),
            )
        )
          throw new Error("INVALID_COHORT_REFS");
        const receipt: Receipt = {
          kind: "cohort_result",
          status: "succeeded",
          plan,
          fingerprint: hash,
          refs,
          execution_turn_id: request.operationId,
        };
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ...model,
                notice:
                  "统计按完整命中组计算，行只展示当前页。可用 {{" + set_id + "}} 展开标准和覆盖。",
              }),
            },
          ],
          details: receipt,
        };
      } catch (error) {
        if (
          context.abortSignal?.aborted ||
          (error instanceof BackendApiError && [401, 403].includes(error.status))
        )
          throw error;
        const api = error instanceof BackendApiError ? error : undefined;
        const failure = {
          kind: "cohort_result",
          status: "error",
          error_code: api?.code ?? "COHORT_UNAVAILABLE",
          retryable: !!api && (api.status === 429 || api.status >= 500),
          message: api?.message ?? "集合分析服务或回执异常，不能据此确认名单。保留独立有效的观测。",
        };
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(failure) }],
          details: failure,
        };
      }
    },
  };
}
