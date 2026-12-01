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
const countUnits = new Set(["个", "户", "人", "笔", "家", "张", "台", "次", "天"]);
const countScales = new Map<string, number>(
  [...countUnits].flatMap((unit) => [[`万${unit}`, 4] as const, [`亿${unit}`, 8] as const]),
);
const dimension = (unit: string): string =>
  ["元", "万元", "亿元"].includes(unit)
    ? "金额"
    : ["%", "比值"].includes(unit)
      ? "比率"
      : countScales.has(unit)
        ? unit.slice(1)
        : unit;

// 比较十进制有效位与指数，不将金额或比例送入浮点数。例：1亿元与100000000元完全相等。
function quantityKey(value: string, inputUnit: string): string {
  const unit = canonicalFilterUnit(inputUnit);
  const [whole, fraction = ""] = value.replaceAll(",", "").replace(/^[+-]/, "").split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  const exponent = significant
    ? (scales.get(unit) ?? countScales.get(unit) ?? 0) -
      fraction.length +
      digits.length -
      significant.length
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
  subject: string | number;
  key: string;
  family: string;
  operator?: Operator;
  bound?: "upper" | "lower";
  metric?: string;
  pairedKey?: string;
  alternatives?: Threshold[];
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

function statedThresholds(question: string, criteria: AnalysisCriterion[], names: MetricNames) {
  const text = question.normalize("NFKC");
  const units = new Set([
    "亿元",
    "万元",
    "元",
    "%",
    "比值",
    ...countUnits,
    ...countScales.keys(),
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
  const groups: Threshold[][] = [],
    separate: Threshold[][] = [];
  let group: Threshold[] = [];
  let previousEnd = 0;
  let conjunction = false;
  let grouping: string | undefined;
  const closeGroup = () => {
    if (group.length > 1) {
      if (conjunction || grouping === "同时") groups.push(group);
      else if (grouping === "分别") separate.push(group);
    }
    group = [];
    conjunction = false;
    grouping = undefined;
  };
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
    const boundLabel = /([上下])限(?:\s*(?:为|是|=|:|改[成为]|调[至为]))?$/.exec(left);
    const bound = boundLabel?.[1] === "上" ? "upper" : boundLabel ? "lower" : undefined;
    if (boundLabel) left = left.slice(0, boundLabel.index).trimEnd();
    const subjectPrefix = (
      boundLabel ? left.replace(/的$/, "") : left.replace(/(?:介于|在)$/, "")
    ).trimEnd();
    const afterOperator = right.slice(postfix?.[0].length ?? 0);
    const afterPossessive = afterOperator.replace(/^的\s*/, "");
    let metric = adjacentMetric(subjectPrefix, afterPossessive, names);
    const trailingName =
      metric &&
      names
        .get(metric)
        ?.filter((term) => term && afterPossessive.startsWith(term))
        .sort((a, b) => b.length - a.length)[0];
    const tail = trailingName ? afterPossessive.slice(trailingName.length) : afterOperator;
    const unit = g.unit ?? (g.prefix === "百分之" ? "%" : "比值");
    const value = decimalToken(g.value ?? g.ratio!);
    if (value === undefined) continue;
    const upperKey = quantityKey(value, unit);
    const from = g.from && decimalToken(g.from);
    const lowerUnit = g.fromUnit ?? unit;
    const range = from !== undefined && (/(?:介于|在)$/.test(left) || right.startsWith("之间"));
    const lowerKey = from === undefined ? undefined : quantityKey(from, lowerUnit);
    // 只连接紧挨前一个数量的条件。独立子问中数量之后的宾语、问句或分号均不延伸此组。
    const between = subjectPrefix.slice(previousEnd).trim();
    const connector = /^(?:(?:,\s*)?(?:[并而]?且|同时|&&|和|与)|[,、])\s*/u.exec(between);
    const following = connector && between.slice(connector[0].length);
    const direct =
      following !== null &&
      !/[,;。？！?!]/u.test(following) &&
      (!metric || !following || names.get(metric)?.includes(following) === true);
    const conditional = operator || bound || range;
    if (!direct || !conditional) closeGroup();
    if (countUnits.has(dimension(unit)) && !conditional && !metric) {
      previousEnd = match.index + match[0].length;
      continue;
    }
    const previous = values.at(-1);
    const sharedSubject =
      direct && !following && previous?.family === dimension(canonicalFilterUnit(unit));
    if (sharedSubject) metric ??= previous.metric;
    const subject = metric ?? (sharedSubject ? previous.subject : match.index);
    if (conditional && !group.length)
      grouping = between
        .split(/[,;。？！?!]/u)
        .at(-1)
        ?.match(/同时|分别/gu)
        ?.at(-1);
    if (direct && conditional) {
      conjunction ||= /且|同时|&&/u.test(connector![0]);
      grouping ??= /^[,、]([^,;。？！?!]*)/u.exec(tail)?.[1]?.match(/同时|分别/gu)?.[0];
    }
    // 连续列出的同量纲、同方向数值可以分别用于同一个条件。
    const alternatives =
      previous &&
      /^(?:、|或|以及)$/.test(between) &&
      previous.family === dimension(canonicalFilterUnit(unit)) &&
      (!previous.operator || !operator || previous.operator[0] === operator[0])
        ? [...(previous.alternatives ?? []), previous]
        : undefined;
    const first = values.length;
    if (lowerKey)
      values.push({
        subject,
        key: lowerKey,
        family: dimension(canonicalFilterUnit(lowerUnit)),
        ...(metric ? { metric } : {}),
        ...(range ? { operator: "gte", pairedKey: upperKey } : {}),
      });
    values.push({
      subject,
      ...(alternatives ? { alternatives } : {}),
      key: upperKey,
      family: dimension(canonicalFilterUnit(unit)),
      ...(bound ? { bound } : {}),
      ...(metric ? { metric } : {}),
      ...(range && lowerKey
        ? { operator: "lte", pairedKey: lowerKey }
        : operator
          ? { operator }
          : {}),
    });
    if (conditional) group.push(...values.slice(first));
    previousEnd = text.length - tail.length;
  }
  closeGroup();
  return { values, groups, separate };
}

export function planFilterCriteria(
  criteria: AnalysisCriterion[],
  question: string,
  previousGroups: readonly AnalysisCriterion[][],
  preserveConditions: boolean,
  names: MetricNames,
): AnalysisCriterion[][] | undefined {
  const previous = previousGroups.flat();
  const key = (c: AnalysisCriterion) => quantityKey(c.value, c.unit);
  const distinctCount = (list: readonly AnalysisCriterion[], ref: string) =>
    new Set(list.filter((c) => c.metric_ref === ref).map((c) => c.operator + key(c))).size;
  if (
    preserveConditions &&
    previous.some(
      (old) => distinctCount(criteria, old.metric_ref) < distinctCount(previous, old.metric_ref),
    )
  )
    return undefined;

  const { values: stated, groups, separate } = statedThresholds(question, criteria, names);
  const family = (c: AnalysisCriterion) => dimension(canonicalFilterUnit(c.unit));
  const upper = (op: Operator) => op === "lt" || op === "lte";
  const matchesOperator = (
    t: Threshold,
    c: AnalysisCriterion,
    prior: readonly AnalysisCriterion[],
  ) => {
    if (t.operator) return c.operator === t.operator;
    if (t.bound) {
      const isUpper = t.bound === "upper";
      const inherited = prior.filter((old) => upper(old.operator) === isUpper);
      return inherited.length
        ? inherited.some((old) => old.operator === c.operator)
        : c.operator === (isUpper ? "lte" : "gte");
    }
    return !prior.length || prior.some((old) => old.operator === c.operator);
  };
  const matchesValue = (t: Threshold, item: AnalysisCriterion) =>
    key(item) === t.key &&
    matchesOperator(
      t,
      item,
      previous.filter((old) => old.metric_ref === item.metric_ref),
    );
  // 每个原文指标必须由独立的正式指标承接；同一指标的上下界可以共用指标引用。
  const incomplete = new Set<Threshold>();
  for (const group of groups) {
    const assigned = new Map<string, Threshold["subject"]>();
    for (const t of [...group].sort((a, b) => Number(!!b.metric) - Number(!!a.metric))) {
      const c = criteria.find(
        (item) =>
          (!t.metric || item.metric_ref === t.metric) &&
          (!assigned.has(item.metric_ref) || assigned.get(item.metric_ref) === t.subject) &&
          (matchesValue(t, item) || t.alternatives?.some((other) => matchesValue(other, item))),
      );
      if (!c) {
        for (const member of group) incomplete.add(member);
        break;
      }
      assigned.set(c.metric_ref, t.subject);
    }
  }
  const grounded = criteria.every((c) => {
    const scoped = stated.filter(
      (t) => t.family === family(c) && (!t.metric || t.metric === c.metric_ref),
    );
    const prior = previous.filter((old) => old.metric_ref === c.metric_ref);
    const sameDimension = criteria.filter((other) => family(other) === family(c));
    if (
      scoped.some(
        (t) =>
          !incomplete.has(t) &&
          t.key === key(c) &&
          (t.metric || sameDimension.every((other) => other.metric_ref === c.metric_ref)) &&
          matchesOperator(t, c, prior) &&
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
    // 只改上界时可以保留已核实的下界。旧值不能顶替本次要求修改的一侧。
    return (
      !scoped.some((t) => !t.bound || (t.bound === "upper") === upper(c.operator)) &&
      prior.some((old) => old.operator === c.operator && key(old) === key(c))
    );
  });
  if (!grounded) return undefined;
  // 一个 filter 步骤计算交集。分别统计时用同一计划的不同步骤签发名单。
  for (const group of separate) {
    const selected = criteria.filter((c) =>
      group.some((t) => (!t.metric || t.metric === c.metric_ref) && matchesValue(t, c)),
    );
    const refs = [...new Set(selected.map((c) => c.metric_ref))].sort();
    if (refs.length < 2) continue;
    if (
      selected.length !== criteria.length ||
      groups.some((joint) =>
        joint.some((t) =>
          selected.some((c) => (!t.metric || t.metric === c.metric_ref) && matchesValue(t, c)),
        ),
      )
    )
      return undefined;
    return refs.map((ref) => selected.filter((c) => c.metric_ref === ref));
  }
  if (!groups.length && previousGroups.length > 1) {
    const inherited = previousGroups
      .map((group) => criteria.filter((c) => group.some((old) => old.metric_ref === c.metric_ref)))
      .filter((group) => group.length);
    if (inherited.flat().length !== criteria.length) return undefined;
    return inherited;
  }
  return [criteria];
}
