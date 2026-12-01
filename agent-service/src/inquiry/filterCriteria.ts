import type { AnalysisCriterion } from "../analysis/contracts.js";

const unitAliases = new Map([
  ["万", "万元"],
  ["亿", "亿元"],
  ["％", "%"],
]);
export const canonicalFilterUnit = (unit: string): string => unitAliases.get(unit) ?? unit;

const scales = new Map([
  ["元", 0],
  ["万元", 4],
  ["亿元", 8],
  ["%", -2],
  ["比值", 0],
]);
const dimension = (unit: string): string =>
  ["元", "万元", "亿元"].includes(unit) ? "金额" : ["%", "比值"].includes(unit) ? "比率" : unit;

// 比较十进制有效位与指数，不将金额或比例送入浮点数。例：1亿元与100000000元完全相等。
function quantityKey(value: string, inputUnit: string): string {
  const unit = canonicalFilterUnit(inputUnit);
  const [whole, fraction = ""] = value.replaceAll(",", "").replace(/^[+-]/, "").split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  const exponent = significant
    ? (scales.get(unit) ?? 0) - fraction.length + digits.length - significant.length
    : 0;
  return JSON.stringify([
    dimension(unit),
    value.startsWith("-") && !!significant,
    significant,
    exponent,
  ]);
}

// 数量词仅用于明确阈值的格式归一，不用浮点运算或自由文本推断数量。
function decimalToken(token: string): string | undefined {
  if (/^[+\-\d]/.test(token)) return token.replace(/^\+/, "");
  const digits = "零一二三四五六七八九";
  const [whole, fraction] = token
    .replace(/^负/, "")
    .replaceAll("两", "二")
    .replaceAll("〇", "零")
    .split("点");
  let value: string;
  if (/[十百千]/.test(whole!)) {
    let total = 0,
      digit = 0,
      previous = 10000;
    for (const c of whole!) {
      const scale = { 十: 10, 百: 100, 千: 1000 }[c];
      if (!scale) {
        digit = digits.indexOf(c);
        continue;
      }
      if (scale >= previous) return undefined;
      total += (digit || 1) * scale;
      previous = scale;
      digit = 0;
    }
    if (digit && previous >= 100 && !whole!.includes("零")) return undefined;
    value = String(total + digit);
  } else value = [...whole!].map((c) => digits.indexOf(c)).join("");
  return (
    (token.startsWith("负") ? "-" : "") +
    value +
    (fraction ? "." + [...fraction].map((c) => digits.indexOf(c)).join("") : "")
  );
}

type Operator = AnalysisCriterion["operator"];
type MetricNames = ReadonlyMap<string, readonly string[]>;
interface Threshold {
  key: string;
  family: string;
  operator?: Operator;
  metric?: string;
  pairedKey?: string;
}

// 只读取紧邻数量的比较符和正式名称。结构化查询目标负责范围、期间和子问。
const operators: Array<[Operator, RegExp]> = [
  ["gte", /(?:>=|≥|大于(?:或)?等于|至少|达到)$/],
  ["lte", /(?:<=|≤|小于(?:或)?等于|至多|最多)$/],
  ["gt", /(?:>|超过|高于|大于|多于|超)$/],
  ["lt", /(?:<|低于|小于|少于|不足|不到)$/],
];
const complement: Record<Operator, Operator> = { gt: "lte", gte: "lt", lt: "gte", lte: "gt" };

function adjacentMetric(left: string, right: string, names: MetricNames): string | undefined {
  const nearest = new Set<string>();
  let longest = 0;
  for (const [ref, terms] of names) {
    for (const term of terms) {
      if (!term || term.length < longest || !(left.endsWith(term) || right.startsWith(term)))
        continue;
      if (term.length > longest) nearest.clear();
      longest = term.length;
      nearest.add(ref);
    }
  }
  return nearest.size === 1 ? [...nearest][0] : undefined;
}

function statedThresholds(
  question: string,
  criteria: AnalysisCriterion[],
  names: MetricNames,
): Threshold[] {
  const text = question.normalize("NFKC");
  const units = new Set([
    "亿元",
    "万元",
    "元",
    "%",
    "比值",
    ...criteria.map((c) => canonicalFilterUnit(c.unit)),
  ]);
  const suffix = [...units]
    .sort((a, b) => b.length - a.length)
    .map((unit) => unit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .concat(["[亿万](?![元名户笔家位个人张台次天万亿美欧港])"])
    .join("|");
  const digits = "零〇一二两三四五六七八九";
  const number =
    "(?:[+-]?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|负?[" +
    digits +
    "十百千]+(?:点[" +
    digits +
    "]+)?)";
  const start = "(?<![\\d.,+\\-eE" + digits + "十百千万亿负])";
  const expression = new RegExp(
    start +
      "(?:(?<from>" +
      number +
      ")\\s*(?<fromUnit>" +
      suffix +
      ")?\\s*(?:至|到|~)\\s*)?(?:(?<prefix>百分之|比值)\\s*(?<ratio>" +
      number +
      ")|(?<value>" +
      number +
      ")\\s*(?<unit>" +
      suffix +
      "))",
    "gu",
  );

  const values: Threshold[] = [];
  for (const match of text.matchAll(expression)) {
    const g = match.groups!;
    let left = text.slice(0, match.index).trimEnd();
    const right = text.slice(match.index + match[0].length).trimStart();
    let operator: Operator | undefined;
    for (const [op, token] of operators) {
      const cmp = token.exec(left);
      if (!cmp) continue;
      left = left.slice(0, cmp.index).trimEnd();
      const negative = /(?:没有|并非|不得|不|没|未)$/.exec(left);
      operator = negative ? complement[op] : op;
      if (negative) left = left.slice(0, negative.index).trimEnd();
      break;
    }
    const postfix = /^(及?以上|及?以下|以内)/.exec(right);
    operator ??= (postfix && (postfix[1]!.endsWith("以上") ? "gte" : "lte")) || undefined;
    const metric = adjacentMetric(
      left.replace(/(?:介于|在)$/, "").trimEnd(),
      right.slice(postfix?.[0].length ?? 0).replace(/^的\s*/, ""),
      names,
    );
    const unit = g.unit ?? (g.prefix === "百分之" ? "%" : "比值");
    const value = decimalToken(g.value ?? g.ratio!);
    if (value === undefined) continue;
    const upperKey = quantityKey(value, unit);
    const from = g.from && decimalToken(g.from);
    const lowerUnit = g.fromUnit ?? unit;
    const range = from !== undefined && (/(?:介于|在)$/.test(left) || right.startsWith("之间"));
    const lowerKey = from === undefined ? undefined : quantityKey(from, lowerUnit);
    if (lowerKey)
      values.push({
        key: lowerKey,
        family: dimension(canonicalFilterUnit(lowerUnit)),
        ...(metric ? { metric } : {}),
        ...(range ? { operator: "gte", pairedKey: upperKey } : {}),
      });
    values.push({
      key: upperKey,
      family: dimension(canonicalFilterUnit(unit)),
      ...(metric ? { metric } : {}),
      ...(range && lowerKey
        ? { operator: "lte", pairedKey: lowerKey }
        : operator
          ? { operator }
          : {}),
    });
  }
  return values;
}

export function filterCriteriaGrounded(
  criteria: AnalysisCriterion[],
  question: string,
  previous: readonly AnalysisCriterion[],
  preserveConditions: boolean,
  names: MetricNames,
): boolean {
  if (
    preserveConditions &&
    previous.some(
      (old) =>
        criteria.filter((c) => c.metric_ref === old.metric_ref).length <
        previous.filter((c) => c.metric_ref === old.metric_ref).length,
    )
  )
    return false;

  const stated = statedThresholds(question, criteria, names);
  const key = (c: AnalysisCriterion) => quantityKey(c.value, c.unit);
  const family = (c: AnalysisCriterion) => dimension(canonicalFilterUnit(c.unit));
  return criteria.every((c) => {
    const scoped = stated.filter(
      (t) => t.family === family(c) && (!t.metric || t.metric === c.metric_ref),
    );
    const prior = previous.filter((old) => old.metric_ref === c.metric_ref);
    const oldDirection = prior.some((old) => old.operator === c.operator);
    const sameDimension = criteria.filter((other) => family(other) === family(c));
    if (
      scoped.some(
        (t) =>
          t.key === key(c) &&
          (t.metric || sameDimension.every((other) => other.metric_ref === c.metric_ref)) &&
          (t.operator ? t.operator === c.operator : !prior.length || oldDirection) &&
          (!t.pairedKey ||
            criteria.some(
              (other) =>
                other.metric_ref === c.metric_ref &&
                key(other) === t.pairedKey &&
                other.operator === (t.operator === "gte" ? "lte" : "gte"),
            )),
      )
    )
      return true;
    // 新写出的门槛不能被旧值顶替；没有涉及本指标时只沿用已核实的原条件。
    return (
      !scoped.length && prior.some((old) => old.operator === c.operator && key(old) === key(c))
    );
  });
}
