import { Type, type Static } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import type { AskMetricRequestContext } from "../requestContext.js";
import { hasInputEvidence } from "./inputEvidence.js";
import { businessDate } from "./resolvers.js";
import type { FieldResolution, ResolvedOrganizations } from "./types.js";
import type { OrgCatalogItem } from "./orgCatalog.js";

const gap = Type.Union([
  Type.Literal("not_found"),
  Type.Literal("needs_confirmation"),
  Type.Literal("ambiguous"),
]);
type Gap = Static<typeof gap>;
const nonempty = Type.String({ minLength: 1 });
const codes = Type.Array(nonempty, { uniqueItems: true });
const collection = Type.Object({ codes, names: Type.Array(nonempty) });
const issuesSchema = Type.Array(
  Type.Object({
    rawValueIndex: Type.Integer({ minimum: 0 }),
    rawValue: Type.String(),
    reason: gap,
  }),
);
const correctionsSchema = Type.Array(
  Type.Object({
    raw: nonempty,
    corrected_code: nonempty,
    corrected_name: nonempty,
  }),
);
const memberSchema = Type.Object({
  rawValueIndex: Type.Integer({ minimum: 0 }),
  rawValue: Type.String(),
  status: Type.Union([Type.Literal("resolved"), gap]),
  source_excerpt: Type.Optional(nonempty),
  match_kind: Type.Optional(
    Type.Union([
      Type.Literal("exact"),
      Type.Literal("corrected"),
      Type.Literal("contains"),
      Type.Literal("model_inferred"),
    ]),
  ),
  from_suggestion: Type.Optional(Type.Boolean()),
  code: Type.Optional(nonempty),
  name: Type.Optional(nonempty),
});

interface Evidence {
  /** 已由宿主绑定的目标编码，仅允许核对原对象，不能授权新对象。 */
  trustedCodes?: readonly string[] | undefined;
  priorPending?: readonly string[] | undefined;
  catalog?: readonly OrgCatalogItem[] | undefined;
  accountCode?: string | undefined;
  requireSource?: boolean;
}
export interface PendingOrganization {
  index: number;
  status: Gap;
  excerpt?: string;
}
export interface CheckedOrganizations {
  kind: "checked";
  confirmed: ResolvedOrganizations;
  pending: PendingOrganization[];
  status: Gap | "resolved";
  unaccounted: string[];
  legacyFailure?: FieldResolution;
}
type Result = CheckedOrganizations | { kind: "invalid" } | { kind: "mismatch" };

function checked(
  selected: Map<string, string>,
  pending: PendingOrganization[],
  mentioned: string[],
): CheckedOrganizations {
  return {
    kind: "checked",
    confirmed: { codes: [...selected.keys()], names: [...selected.values()] },
    pending,
    unaccounted: mentioned.filter((code) => !selected.has(code)),
    status:
      pending.find((item) => item.status === "ambiguous")?.status ??
      pending.find((item) => item.status === "not_found")?.status ??
      pending[0]?.status ??
      "resolved",
  };
}

function explicitCode(question: string, code: string) {
  return question.match(/[a-zA-Z0-9_-]+/gu)?.includes(code);
}

/** 旧后端没有逐项依据。混合回执仅在输入与返回的正式名或编码逐项对应时允许保留子集。 */
function legacy(
  raw: string[],
  result: FieldResolution,
  question: string,
  evidence: Evidence,
  mentioned: string[],
): Result {
  const metadata = result.metadata;
  const selected = new Map<string, string>();
  const pending: PendingOrganization[] = [];
  const status = result.status;
  const weak =
    (metadata?.resolution_source && metadata.resolution_source !== "exact") ||
    (metadata?.corrections !== undefined &&
      (!Array.isArray(metadata.corrections) || metadata.corrections.length > 0));
  if (status === "resolved" && !weak) {
    const value = result.value;
    if (
      !Check(Type.Object({ codes, names: Type.Optional(Type.Array(nonempty)) }), value) ||
      !value.codes.length ||
      (value.names && value.names.length !== value.codes.length)
    )
      return { kind: "invalid" };
    for (const [i, code] of value.codes.entries()) {
      const item = evidence.catalog?.find((o) => o.code === code);
      if (evidence.catalog && (!item || (value.names && value.names[i] !== item.name)))
        return { kind: "invalid" };
      const name = item?.name ?? value.names?.[i];
      if (!name) return { kind: "invalid" };
      selected.set(code, name);
    }
    if (
      evidence.requireSource &&
      !raw.every((name) =>
        selected.has(name) ? explicitCode(question, name) : hasInputEvidence(question, name),
      ) &&
      !value.codes.every(
        (code) => mentioned.includes(code) || evidence.trustedCodes?.includes(code),
      )
    )
      return { kind: "mismatch" };
    return checked(selected, [], mentioned);
  }
  const reason = status === "resolved" ? "needs_confirmation" : status;
  if (!Check(gap, reason)) return { kind: "invalid" };
  const partial = metadata?.partialMembers;
  if (!partial && evidence.requireSource && !raw.some((name) => hasInputEvidence(question, name)))
    return { kind: "mismatch" };
  if (
    partial &&
    !weak &&
    Check(collection, partial) &&
    partial.codes.length === partial.names.length &&
    Check(Type.Array(Type.Object({ rawValue: nonempty })), metadata?.issues)
  ) {
    const issues = new Set(metadata.issues.map((issue) => issue.rawValue));
    for (const [index, name] of raw.entries()) {
      if (issues.has(name)) {
        const bound = hasInputEvidence(question, name) || evidence.priorPending?.includes(name);
        pending.push({ index, ...(bound ? { excerpt: name } : {}), status: reason });
        continue;
      }
      const matches = partial.codes.filter((code, i) => code === name || partial.names[i] === name);
      const code = matches[0];
      const formal = code && partial.names[partial.codes.indexOf(code)];
      const bound =
        (code === name ? explicitCode(question, name) : hasInputEvidence(question, name)) ||
        (code && evidence.trustedCodes?.includes(code));
      if (
        code &&
        formal &&
        matches.length === 1 &&
        bound &&
        (!evidence.catalog ||
          evidence.catalog.some((item) => item.code === code && item.name === formal))
      )
        selected.set(code, formal);
    }
    if (
      selected.size === partial.codes.length &&
      pending.length === issues.size &&
      pending.length &&
      selected.size + pending.length === raw.length
    )
      return checked(selected, pending, mentioned);
  }
  const unresolved = checked(
    new Map(),
    raw.map((excerpt, index) => ({
      index,
      status: reason,
      ...(hasInputEvidence(question, excerpt) ? { excerpt } : {}),
    })),
    mentioned,
  );
  if (!partial && status !== "resolved")
    unresolved.legacyFailure = {
      status,
      ...(result.candidates ? { candidates: result.candidates } : {}),
    };
  return unresolved;
}

/** 名称的身份由后端解析，输入位置、原文和当前目标由 Agent 核对。计数和集合不参与反推。 */
export function readNamedOrganizations(
  raw: string[],
  result: FieldResolution,
  question: string,
  evidence: Evidence = {},
): Result {
  const metadata = result.metadata;
  const mentioned = metadata?.source_codes ?? [];
  if (!Check(codes, mentioned)) return { kind: "invalid" };
  if (!metadata || !Object.hasOwn(metadata, "members"))
    return legacy(raw, result, question, evidence, mentioned);
  const members = metadata.members;
  const nested = metadata.pending_source_codes ?? [];
  if (
    !raw.length ||
    !Check(codes, nested) ||
    nested.some((code) => !mentioned.includes(code)) ||
    !Check(Type.Array(memberSchema), members) ||
    members.length !== raw.length ||
    (result.status !== "resolved" && !Check(gap, result.status))
  )
    return { kind: "invalid" };

  const selected = new Map<string, string>();
  const reported = new Map<string, string>();
  const pending: PendingOrganization[] = [];
  const positions = new Set<number>();
  // 原称内唯一的目录片段由后端根据位置标出，不视为另一次点名，也不能单独执行。
  const pendingCodes = new Set<string>(nested);
  for (const member of members) {
    const {
      rawValueIndex: index,
      rawValue,
      source_excerpt: excerpt,
      code,
      name,
      match_kind: match,
    } = member;
    const input = raw[index];
    if (
      !input ||
      positions.has(index) ||
      (rawValue !== input && !(rawValue === "" && member.status === "not_found")) ||
      (excerpt && !question.includes(excerpt))
    )
      return { kind: "invalid" };
    positions.add(index);
    if (member.status === "resolved") {
      if (
        !code ||
        !name ||
        !match ||
        (reported.has(code) && reported.get(code) !== name) ||
        (evidence.catalog &&
          !evidence.catalog.some((item) => item.code === code && item.name === name))
      )
        return { kind: "invalid" };
      reported.set(code, name);
      const trusted = evidence.trustedCodes?.includes(code) && (input === code || input === name);
      const prior = evidence.priorPending?.includes(input);
      const account =
        evidence.accountCode === code &&
        (input === code || input === name) &&
        raw.length === 1 &&
        !mentioned.length;
      if (
        match === "exact" &&
        !member.from_suggestion &&
        !nested.includes(code) &&
        ((excerpt && mentioned.includes(code)) ||
          trusted ||
          prior ||
          ((input === code || input === name) && explicitCode(question, code)) ||
          account)
      ) {
        selected.set(code, name);
        continue;
      }
    } else if (code || name || match || member.from_suggestion) return { kind: "invalid" };

    // 待确认的纠错和重名项已被逐项处理。不能用它们执行，也不能误报为漏选。
    if (excerpt && code) pendingCodes.add(code);
    const label =
      excerpt ??
      (rawValue &&
      (evidence.priorPending?.includes(rawValue) || hasInputEvidence(question, rawValue))
        ? rawValue
        : undefined);
    pending.push({
      index,
      status: member.status === "resolved" ? "needs_confirmation" : member.status,
      ...(label ? { excerpt: label } : {}),
    });
  }

  // 新旧字段必须描述同一份返回。缺项、错位或冲突都不能降级为旧协议的成功结果。
  const complete = result.status === "resolved";
  const summary = complete ? result.value : metadata.partialMembers;
  const issues = metadata.issues;
  if (issues !== undefined) {
    const gaps = new Map(
      members.filter((m) => m.status !== "resolved").map((m) => [m.rawValueIndex, m]),
    );
    if (!Check(issuesSchema, issues)) return { kind: "invalid" };
    for (const issue of issues) {
      const member = gaps.get(issue.rawValueIndex);
      if (member?.status !== issue.reason || member.rawValue !== issue.rawValue)
        return { kind: "invalid" };
      gaps.delete(issue.rawValueIndex);
    }
    if (gaps.size) return { kind: "invalid" };
  }
  if (metadata.corrections !== undefined) {
    const corrected = members.filter((m) => m.match_kind === "corrected");
    if (!Check(correctionsSchema, metadata.corrections)) return { kind: "invalid" };
    for (const correction of metadata.corrections) {
      const index = corrected.findIndex(
        (m) =>
          m.code === correction.corrected_code &&
          m.name === correction.corrected_name &&
          (m.source_excerpt ?? m.rawValue) === correction.raw,
      );
      if (index < 0) return { kind: "invalid" };
      corrected.splice(index, 1);
    }
    if (corrected.length) return { kind: "invalid" };
  }
  if (metadata.resolution_source !== undefined) {
    const sources = new Set(
      members.map((m) => (m.from_suggestion ? "model_inferred" : m.match_kind)),
    );
    const expected = (["model_inferred", "corrected", "contains", "exact"] as const).find((s) =>
      sources.has(s),
    );
    if (!complete || metadata.resolution_source !== expected) return { kind: "invalid" };
  }
  if (
    complete !== members.every((m) => m.status === "resolved") ||
    (nested.length > 0 && !members.some((m) => m.status !== "resolved" && m.source_excerpt)) ||
    (!complete && result.value !== undefined) ||
    (complete && metadata.partialMembers !== undefined) ||
    ((reported.size || summary !== undefined) &&
      (!Check(collection, summary) ||
        summary.codes.length !== reported.size ||
        summary.names.length !== reported.size ||
        summary.codes.some((code, i) => reported.get(code) !== summary.names[i])))
  )
    return { kind: "invalid" };
  if (
    pending.some((item) => !item.excerpt) &&
    !selected.size &&
    !raw.some((name) => hasInputEvidence(question, name))
  )
    return { kind: "mismatch" };
  return checked(
    selected,
    pending,
    mentioned.filter((code) => !pendingCodes.has(code)),
  );
}

/** 历史、报告及已接纳目标只接受原编码本身。旧回执可缺少逐项信息，但不能有纠错或部分命中。 */
export function verifiedOrganizationCodes(result: FieldResolution, expected: string[]): boolean {
  const meta = result.metadata;
  const value = result.value;
  if (result.status !== "resolved" || !expected.length || !Check(codes, expected) ||
      !Check(Type.Object({codes}), value) || value.codes.length !== expected.length ||
      !expected.every(code => value.codes.includes(code)) ||
      meta?.partialMembers !== undefined ||
      (meta?.resolution_source !== undefined && meta.resolution_source !== "exact") ||
      (meta?.corrections !== undefined && !Check(Type.Array(correctionsSchema.items, {maxItems: 0}), meta.corrections)))
    return false;
  if (!meta || !Object.hasOwn(meta, "members")) return true;
  const checked = readNamedOrganizations(expected, result, "", {trustedCodes: expected});
  return checked.kind === "checked" && !checked.pending.length &&
    Check(Type.Array(memberSchema), meta.members) &&
    meta.members.every(item => item.code === expected[item.rawValueIndex]);
}

export async function resolveNamedOrganizations(
  request: AskMetricRequestContext,
  names: string[],
  signal?: AbortSignal,
  evidence: Evidence = {},
): Promise<Result> {
  const result = await request.backend.resolveBusinessField(
    "organization",
    names,
    { signal },
    undefined,
    { business_date: businessDate(), source_question: request.originalMessage },
  );
  return readNamedOrganizations(names, result, request.originalMessage, evidence);
}

export function queryMembers(result: CheckedOrganizations): ResolvedOrganizations | undefined {
  if (!result.confirmed.codes.length) return;
  const pending = result.pending.flatMap((item) => (item.excerpt ? [item.excerpt] : []));
  if (pending.length !== result.pending.length) return;
  return {
    ...result.confirmed,
    ...(pending.length ? { unresolved_names: [...new Set(pending)] } : {}),
  };
}
