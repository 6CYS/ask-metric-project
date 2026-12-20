import { createHash } from "node:crypto";
import type { AnalysisPlan } from "../analysis/contracts.js";
import type { ResolvedOrganizations } from "../business-context/types.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import type { QueryDate } from "./sourceConditions.js";
import type { QueryInput } from "./queryTools.js";

export const rankingLimit = (input: Pick<QueryInput, "top_n">, orgs: ResolvedOrganizations) =>
  input.top_n ?? Math.min(orgs.codes.length, 100);

export function queryIdentity(
  request: AskMetricRequestContext,
  refs: string[],
  orgs: ResolvedOrganizations,
  date: QueryDate,
  input: Omit<QueryInput, "purpose" | "metric_refs">,
  independentFilterSteps?: AnalysisPlan["steps"],
) {
  // 目的说明不改变查询；集合排序后生成稳定键，后端仍校验真实请求与幂等键的一致性。
  return createHash("sha256")
    .update(
      JSON.stringify({
        actor: request.actor.id,
        session: request.sessionId,
        operation: request.operationId,
        ...(input.target_ref ? { target: input.target_ref } : {}),
        metrics: [...refs].sort(),
        orgs: [...orgs.codes].sort(),
        ...(orgs.unresolved_names?.length ? { unresolved_orgs: [...orgs.unresolved_names].sort() } : {}),
        scope: orgs.scope ?? null,
        fingerprint: orgs.scope_fingerprint ?? null,
        date,
        method: input.method,
        comparisons: [...(input.comparisons ?? [])].sort(),
        ...(input.method === "filter" ? { criteria: input.criteria } : {}),
        ...(input.rank_by ? {rank_by: input.rank_by, rank_limit: input.top_n, rank_position: input.position ?? "top"} : {}),
        ...(independentFilterSteps ? {filter_groups: independentFilterSteps.map(step => step.criteria)} : {}),
        position: input.method === "ranking" ? (input.position ?? "top") : null,
        top_n: input.method === "ranking" ? rankingLimit(input, orgs) : null,
        relation_id: input.relation_id ?? null,
      }),
    )
    .digest("hex");
}
