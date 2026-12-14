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
  subjectText: string;
  key: string;
  family: string;
  operator?: Operator;
  bound?: "upper" | "lower";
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

  let previousEnd = 0;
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
    const unit = g.unit ?? (g.prefix === "百分之" ? "%" : "比值");
    const value = decimalToken(g.value ?? g.ratio!);
    if (value === undefined) continue;
    const upperKey = quantityKey(value, unit);
    const from = g.from && decimalToken(g.from);
    const lowerUnit = g.fromUnit ?? unit;
    const range = from !== undefined && (/(?:介于|在)$/.test(left) || right.startsWith("之间"));
    const lowerKey = from === undefined ? undefined : quantityKey(from, lowerUnit);
    const conditional = operator || bound || range;
    if (countUnits.has(dimension(unit)) && !conditional && !metric) continue;
    const between = subjectPrefix.slice(previousEnd).trim();
    const previous = values.at(-1);
    const sameSubject = previous && /^(?:[,、]|且|并且|和|与|&&|\s)*$/u.test(between);
    if (sameSubject) metric ??= previous.metric;
    const subject = metric ?? (sameSubject ? previous.subject : match.index);
    if (lowerKey)
      values.push({
        subject,
        subjectText: subjectPrefix,
        key: lowerKey,
        family: dimension(canonicalFilterUnit(lowerUnit)),
        ...(metric ? { metric } : {}),
        ...(range ? { operator: "gte", pairedKey: upperKey } : {}),
      });
    values.push({
      subject,
      subjectText: subjectPrefix,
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
    previousEnd = match.index + match[0].length;
  }
  return values;
}

type CriterionSource = {
  kind: "quantity" | "positive_change" | "negative_change" | "inherit";
  excerpt: string;
};
type SourcedCriterion = AnalysisCriterion & {source?: CriterionSource};
const valueKey = (c: AnalysisCriterion) => quantityKey(c.value, c.unit);
const criterionKey = (c: AnalysisCriterion) => JSON.stringify([c.metric_ref, c.operator, valueKey(c)]);
const upper = (op: Operator) => op === "lt" || op === "lte";

/** 定性条件的方向由模型按原问提交。只核验正式比较口径、零边界和连续出处，不猜测省略的字。 */
export function filterDirectionIssue(c: SourcedCriterion, question: string, comparisonMetrics: ReadonlySet<string>) {
  const source = c.source;
  if (source?.kind !== "positive_change" && source?.kind !== "negative_change") return;
  if (!comparisonMetrics.has(c.metric_ref))
    return {field: "metric_ref", message: "请使用正式比较指标，增幅还须有已确认的比例编码。"};
  if (c.value !== "0" || c.operator !== (source.kind === "positive_change" ? "gt" : "lt"))
    return {field: c.value !== "0" ? "value" : "operator", message: "定性方向使用零边界，positive_change 对应 gt，negative_change 对应 lt。"};
  if (!source.excerpt.trim() || !question.includes(source.excerpt))
    return {field: "source.excerpt", message: "source.excerpt 与本轮原文不一致。请逐字摘录对应的连续变化短语，保留限定词，不拼接指标名。只修正摘录，沿用已声明的机构、期间和其余条件。"};
}

export function planFilterCriteria(
  criteria: SourcedCriterion[],
  question: string,
  previousGroups: readonly AnalysisCriterion[][],
  preserveConditions: boolean,
  names: MetricNames,
  groups?: readonly number[][],
  comparisonMetrics: ReadonlySet<string> = new Set(),
  parentQuestion?: string,
): AnalysisCriterion[][] | undefined {
  const previous = previousGroups.flat();
  criteria = criteria.map(c => {
    if (c.source?.kind === "inherit" || (!c.source && c.unit === "原值")) {
      const inherited = previous.find(old => old.basis === "sign" && old.metric_ref === c.metric_ref &&
        old.operator === c.operator && old.value === c.value);
      if (inherited) return {...c, ...inherited};
    }
    return c;
  });
  const previousKeys = new Set(previous.map(criterionKey));
  const distinctCount = (items: AnalysisCriterion[], ref: string) =>
    new Set(items.filter(item => item.metric_ref === ref).map(criterionKey)).size;
  if (preserveConditions && previous.some(old =>
    distinctCount(criteria, old.metric_ref) < distinctCount(previous, old.metric_ref))) return undefined;

  const stated = statedThresholds(question, criteria, names);
  const priorFor = (c: AnalysisCriterion) => previous.filter(p => p.metric_ref === c.metric_ref);
  function matches(t: Threshold, c: AnalysisCriterion) {
    if (t.key !== valueKey(c) || t.metric && t.metric !== c.metric_ref) return false;
    if (t.operator) return t.operator === c.operator;
    const prior = priorFor(c);
    if (t.bound) {
      const side = t.bound === "upper";
      const oldBounds = prior.filter(old => upper(old.operator) === side);
      return oldBounds.length ? oldBounds.some(old => old.operator === c.operator)
        : c.operator === (side ? "lte" : "gte");
    }
    return !prior.length || prior.some(old => old.operator === c.operator);
  }
  function supports(t: Threshold, c: SourcedCriterion) {
    if (!matches(t, c)) return false;
    return t.metric || c.source?.kind === "quantity" || criteria.every(other =>
      other.source?.kind === "positive_change" || other.source?.kind === "negative_change" ||
      other.source?.kind === "inherit" || dimension(canonicalFilterUnit(other.unit)) !== t.family ||
      c.metric_ref === other.metric_ref);
  }
  for (const c of criteria) {
    const inherited = previousKeys.has(criterionKey(c));
    if (c.source?.kind === "inherit") {
      const {excerpt} = c.source;
      if (!inherited || !excerpt.trim()) return undefined;
      if (question.includes(excerpt)) continue;
      // 父问题的摘录只能证明原条件；仍须在下方核对本轮是否给出了替换值。
      if (!parentQuestion?.includes(excerpt) || !statedThresholds(excerpt, previous, names).some(t =>
        matches(t, c) && (t.metric || previous.every(old => old.metric_ref === c.metric_ref ||
          dimension(canonicalFilterUnit(old.unit)) !== t.family)))) return undefined;
    } else if (c.source) {
      const {kind, excerpt} = c.source;
      if (kind !== "quantity") {
        if (filterDirectionIssue(c, question, comparisonMetrics)) return undefined;
        continue;
      }
      const verbatim = question.includes(excerpt);
      const quoted = statedThresholds(excerpt, criteria, names).filter(t =>
        t.key === valueKey(c) && (!t.metric || t.metric === c.metric_ref) &&
        (!t.operator && !t.bound || matches(t, c)));
      if (!quoted.length) return undefined;
      const family = dimension(canonicalFilterUnit(c.unit));
      const soleMetric = criteria.every(other => other.metric_ref === c.metric_ref ||
        dimension(canonicalFilterUnit(other.unit)) !== family) &&
        stated.every(t => t.family !== family || !t.metric || t.metric === c.metric_ref);
      // 省略主语的门槛只能归给唯一可核实的指标。重述的名称和数量边界须分别在原题有依据。
      if (!quoted.some(q => {
        if (verbatim && (q.subjectText || soleMetric || (!q.operator && priorFor(c).length))) return true;
        return stated.some(t => matches(t, c) && t.operator && t.operator === q.operator &&
          (t.metric === c.metric_ref && (verbatim || q.metric === c.metric_ref) ||
            soleMetric && q.subjectText && stated.some(anchor => anchor.family === family &&
              anchor.subjectText.endsWith(q.subjectText))));
      })) return undefined;
      // 重申父条件可以沿用原数；只摘一个旧数字时，不能遗漏本轮尚无条件承接的新值。
      if (inherited && !quoted.some(t => t.metric || t.operator || t.bound) &&
          stated.some(t => t.family === dimension(canonicalFilterUnit(c.unit)) &&
            (!t.metric || t.metric === c.metric_ref) &&
            ![...criteria, ...previous].some(item => valueKey(item) === t.key))) return undefined;
    }
    if (stated.some(t => supports(t, c))) continue;
    if (!inherited || c.source?.kind === "quantity" || stated.some(t =>
      t.family === dimension(canonicalFilterUnit(c.unit)) && (!t.metric || t.metric === c.metric_ref) &&
      (!t.bound || (t.bound === "upper") === upper(c.operator)) &&
      // 其余指标可由各自的已核实条件或此次显式摘录承接。
      !previous.some(old => !t.operator && !t.bound && valueKey(old) === t.key) &&
      !criteria.some(other => other !== c && supports(t, other)))) return undefined;
  }
  let result: SourcedCriterion[][];
  if (groups) {
    const indices = groups.flat();
    if (!groups.length || groups.some(group => !group.length) || indices.length !== criteria.length ||
        new Set(indices).size !== criteria.length ||
        indices.some(index => !Number.isInteger(index) || index < 1 || index > criteria.length)) return undefined;
    result = groups.map(group => group.map(index => criteria[index - 1]!));
  } else if (preserveConditions && previousGroups.length > 1) {
    result = previousGroups.map(() => []);
    for (const c of criteria) {
      const exact = previousGroups.filter(group => group.some(old => criterionKey(old) === criterionKey(c)));
      const possible = exact.length ? exact : previousGroups.filter(group =>
        group.some(old => old.metric_ref === c.metric_ref && upper(old.operator) === upper(c.operator)));
      if (possible.length !== 1) return undefined;
      result[previousGroups.indexOf(possible[0]!) ]!.push(c);
    }
  } else result = [criteria];

  // 每个明确门槛都须有条件承接。同一份名单内核对指标归属，不同名单可以独立引用同一指标。
  const bindings = result.flatMap(group => {
    const owners = new Map<string, Threshold["subject"]>();
    return group.map(criterion => ({criterion, owners}));
  });
  const used = new Set<string>();
  const required = stated.filter(t => t.operator || t.bound).sort((a, b) => Number(!!b.metric) - Number(!!a.metric));
  for (const t of required) {
    const binding = bindings.find(({criterion: c, owners}) => supports(t, c) &&
      (!used.has(criterionKey(c)) || t.metric && owners.get(c.metric_ref) === t.metric) &&
      (!owners.has(c.metric_ref) || owners.get(c.metric_ref) === t.subject));
    if (!binding) return undefined;
    binding.owners.set(binding.criterion.metric_ref, t.subject);
    used.add(criterionKey(binding.criterion));
  }

  // 显式区间是一条双边界条件；拆开会把区间外的机构也计入其中。
  for (const group of result) {
    if (group.some(c => stated.some(t => t.pairedKey && supports(t, c) &&
      !group.some(other => other.metric_ref === c.metric_ref && valueKey(other) === t.pairedKey &&
        other.operator === (t.operator === "gte" ? "lte" : "gte"))))) return undefined;
  }
  return result.map(group => group.map(({metric_ref, operator, value, unit, basis, source}) => {
    if (basis === "sign" || source?.kind === "positive_change" || source?.kind === "negative_change")
      return {metric_ref, operator, value, unit: "原值", basis: "sign"};
    return {metric_ref, operator, value, unit};
  }));
}

export function filterCriteriaGrounded(
  criteria: SourcedCriterion[], question: string, previous: AnalysisCriterion[], preserve: boolean,
  comparisons: ReadonlySet<string>,
) {
  return planFilterCriteria(criteria, question, [previous], preserve, new Map(), undefined, comparisons) !== undefined;
}
