import { Type, type Static } from "@earendil-works/pi-ai";
import { replyOrdinals } from "../business-context/clarificationOptions.js";
import { hasInputEvidence, normalizeInputEvidence } from "../business-context/inputEvidence.js";
import { businessDate } from "../business-context/resolvers.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import { isCalendarDate } from "../tools/shared.js";

export const clarificationFields = {
  metric: "指标名称",
  organization: "机构或范围",
  period: "查询日期或期间",
  definition: "指标统计口径",
} as const;
export type ClarificationField = keyof typeof clarificationFields;

const calendarLimits = {
  quarter: "一个季度只有三个月",
  half_year: "半年只有六个月",
  year: "一年只有十二个月",
  week: "一周只有七天",
} as const;

export const periodClarification = Type.Object({
  period_limit: Type.Optional(
    Type.Union(
      [
        Type.Literal("quarter"),
        Type.Literal("half_year"),
        Type.Literal("year"),
        Type.Literal("week"),
      ],
      { description: "仅当用户给出的月或日序号超出所属周期时，填该周期以说明有效范围。" },
    ),
  ),
  period_choices: Type.Optional(
    Type.Array(
      Type.Object(
        {
          expression: Type.String({ minLength: 1, maxLength: 64 }),
          date: Type.Optional(Type.String({ minLength: 10, maxLength: 10 })),
        },
        { additionalProperties: false },
      ),
      {
        minItems: 2,
        maxItems: 2,
        description:
          "同一时点有两个冲突表述时，按原文顺序给出两段日期原文，请用户二选一。并列查询不适用。",
      },
    ),
  ),
});

type PeriodQuestion = Static<typeof periodClarification>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 只补全用户已被要求澄清的日历错误。解析被拒的完整周期序号，不扫描整句或重定向查询。 */
export function rejectedPeriodLimit(details: unknown, original: string): PeriodQuestion["period_limit"] {
  if (!isRecord(details) || details.code !== "ANALYSIS_DATE_UNRESOLVED") return;
  const value = details.resolution;
  if (!isRecord(value) || value.status !== "invalid" || !isRecord(value.metadata)
      || value.metadata.reason !== "unsupported_expression" || typeof value.expression !== "string"
      || !hasInputEvidence(original, value.expression)) return;
  const match = /^(?:(?:上|下|本|这|前|今|去|明)(?:一?个|一)?)?(季度?|半年|年|周|星期)(?:内|的)?第(\d{1,2}|[一二两三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?)个?(月|天|日)$/u
    .exec(normalizeInputEvidence(value.expression));
  if (!match) return;
  const [, period, token, unit] = match;
  const [ordinal] = replyOrdinals(token ?? "");
  if (ordinal === undefined) return;
  if (period === "周" || period === "星期") return unit !== "月" && ordinal > 7 ? "week" : undefined;
  if (unit !== "月") return;
  if (period === "年") return ordinal > 12 ? "year" : undefined;
  if (period === "半年") return ordinal > 6 ? "half_year" : undefined;
  return ordinal > 3 ? "quarter" : undefined;
}

/** 只展示两个不同的、可回指的日历候选。日期解析复用正式取数的接口，不回显自由正文或改写查询。 */
export async function periodQuestion(
  { period_limit: limit, period_choices: choices }: PeriodQuestion,
  request: AskMetricRequestContext,
  signal?: AbortSignal,
): Promise<string> {
  const fallback = "请确认查询日期或期间。";
  if (limit)
    return `${calendarLimits[limit]}，请确认想查询其中的哪一${limit === "week" ? "天" : "个月"}。`;
  if (choices?.length !== 2) return fallback;
  const original = normalizeInputEvidence(request.originalMessage);
  let offset = 0;
  for (const { expression } of choices) {
    const term = normalizeInputEvidence(expression);
    const start = original.indexOf(term, offset);
    if (!term || start < 0) return fallback;
    offset = start + term.length;
  }
  const source = { business_date: businessDate(), source_question: request.originalMessage };
  const [first, second] = await Promise.all(
    choices.map(async ({ expression }) => {
      const result = await request.backend.resolveBusinessField(
        "date",
        [expression],
        { signal },
        undefined,
        source,
      );
      const value = result.value;
      if (
        result.status !== "resolved" ||
        result.metadata?.resolution_source !== "deterministic" ||
        !value ||
        typeof value !== "object" ||
        !("start" in value) ||
        !("end" in value) ||
        typeof value.start !== "string" ||
        value.start !== value.end ||
        !isCalendarDate(value.start)
      )
        return;
      return value.start;
    }),
  );
  if (!first || !second || first === second) return fallback;
  return `这两个时点不同，请确认要查 ${first} 还是 ${second}？`;
}
