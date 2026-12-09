import { Type } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import { reportLayoutSchema, validReportLayout } from "../reportFormat.js";

const datePolicy = Type.Union([Type.Literal("per_metric_latest"), Type.Literal("common_core_snapshot")]);
const code = Type.String({ minLength: 1, maxLength: 150 });
const codes = (maxItems: number) => Type.Array(code, { maxItems, uniqueItems: true });
const queryPolicy = Type.Object({
  date_policy: datePolicy,
  single_org_date_policy: Type.Optional(Type.Union([datePolicy, Type.Null()])),
  core_metric_codes: codes(24),
  rank_metric_codes: codes(4),
  compare_pairs: Type.Array(Type.Tuple([code, code]), { maxItems: 7, uniqueItems: true }),
});

const planSchema = Type.Object({
  version: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  entry: Type.Object({
    id: Type.String({ minLength: 1, maxLength: 128 }),
    title: Type.String({ minLength: 1, maxLength: 200 }),
    text: Type.String({ minLength: 1, maxLength: 8000 }),
    enabled: Type.Literal(true),
    batch_query_enabled: Type.Literal(true),
    report_layout: Type.Optional(reportLayoutSchema),
    metric_codes: Type.Array(code, { minItems: 1, maxItems: 24, uniqueItems: true }),
    query_policy: Type.Optional(Type.Union([queryPolicy, Type.Null()])),
  }),
});

export function readKnowledgePlan(value: unknown, id: string) {
  if (
    !Check(planSchema, value) || value.entry.id !== id ||
    (value.entry.report_layout !== undefined && !validReportLayout(value.entry.report_layout))
  ) throw new Error("INVALID_KNOWLEDGE_ANALYSIS_PLAN");
  const { entry } = value;
  const policy = entry.query_policy;
  if (policy && (
    [...policy.core_metric_codes, ...policy.rank_metric_codes, ...policy.compare_pairs.flat()]
      .some(code => !entry.metric_codes.includes(code)) ||
    policy.compare_pairs.some(([left, right]) => left === right)
  )) throw new Error("INVALID_KNOWLEDGE_ANALYSIS_PLAN");
  return {
    ...entry,
    version: value.version,
    date_policy: policy?.date_policy ?? "per_metric_latest",
    single_org_date_policy: policy?.single_org_date_policy,
    core_metric_codes: policy?.core_metric_codes.length ? policy.core_metric_codes : entry.metric_codes,
    rank_metric_codes: policy?.rank_metric_codes.length ? policy.rank_metric_codes : entry.metric_codes.slice(0, 4),
    compare_pairs: policy?.compare_pairs ?? [],
  };
}

export type KnowledgePlan = ReturnType<typeof readKnowledgePlan>;
