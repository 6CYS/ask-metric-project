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
type RankingScope = {metricRef: string; topN: number; baseName: string; unit: string};
type FilterScope = RankingScope | {organizationCount: number; units: ReadonlyMap<string, string | null | undefined>};
interface Threshold {
  key: string;
  family: string;
  operator: Operator | undefined;
  metric: string | undefined;
  pairedKey?: string;
}

// 中文条件的方向和开闭由模型提交。这里只对照原文中的数学符号。
const symbols = new Map<string, Operator>([
  [">=", "gte"], ["≥", "gte"], ["<=", "lte"], ["≤", "lte"], [">", "gt"], ["<", "lt"],
]);

function catalogMetric(text: string, names: MetricNames): string | null | undefined {
  const matches = new Set<string>();
  let longest = 0;
  for (const [ref, terms] of names) {
    for (const term of terms) {
      if (!term || term.length < longest || !text.includes(term)) continue;
      if (term.length > longest) matches.clear();
      longest = term.length;
      matches.add(ref);
    }
  }
  // 只有完全未匹配时才可排除这个量纲。多个同名指标仍可能对应真实门槛。
  return matches.size > 1 ? null : [...matches][0];
}

function statedThresholds(question: string, criteria: AnalysisCriterion[], names: MetricNames, scope?: FilterScope) {
  const ranking = scope && "topN" in scope ? scope : undefined;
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
      "))" +
      (ranking ? "|" + start + "(?<size>" + number + ")(?![\\d." + digits + "十百千万亿点年月日])" : ""),
    "gu",
  );

  const values: Threshold[] = [];

  // 只让正式排名指标对应的唯一名额分隔条件。日期、计数门槛和区间不能因同值而被抵扣。
  const tokens = [...text.matchAll(expression)];
  const comparisonSymbol = /[<>≥≤=]\s*$/u;
  const sizes = ranking && dimension(ranking.unit) !== "家" ? tokens.filter((match, i) => {
    const g = match.groups;
    const count = g?.size ?? (g?.unit === "家" ? g.value : undefined);
    if (!count || g?.from || decimalToken(count) !== String(ranking.topN)) return false;
    const prior = tokens[i - 1];
    const before = text.slice(prior ? prior.index + prior[0].length : 0, match.index);
    if (comparisonSymbol.test(before)) return false;
    const metric = catalogMetric(before, names);
    return metric === ranking.metricRef || (metric && names.get(metric)?.includes(ranking.baseName));
  }) : [];
  const size = sizes.length === 1 ? sizes[0] : undefined;
  const matches = tokens.filter(match => !match.groups?.size || match === size);
  const parts = matches.map((match, i) => {
    const prior = matches[i - 1];
    return text.slice(prior ? prior.index + prior[0].length : 0, match.index);
  });
  const last = matches.at(-1);
  if (!last) return values;
  parts.push(text.slice(last.index + last[0].length));
  // 只比对数量两侧的目录原名或别名，不按连接词推断指标或分组。
  const labels = parts.map(part => catalogMetric(part, names));
  // 已核实的机构数不能向后绑定给金额或比率，否则还会错移后续门槛的指标归属。
  const first = matches[0]?.groups;
  let offset = !size && !labels[0] && labels.at(-1) ? 1 : 0;
  if (labels[0] === undefined && labels.at(-1) !== undefined && scope && "organizationCount" in scope &&
      first?.unit === "家" && first.value &&
      !first.from && !comparisonSymbol.test(parts[0] ?? "") && decimalToken(first.value) === String(scope.organizationCount)) {
    // 同一段有多个指标时，先核对量纲相符的门槛，避免被更长的金额指标名遮住。
    const counts = new Map([...names].filter(([ref]) => scope.units.get(ref) === first.unit));
    const count = catalogMetric(parts[1] ?? "", counts);
    if (count === null) return undefined;
    if (count) {
      labels[1] = count;
      offset = 1;
    } else if (labels[1] && scales.has(canonicalFilterUnit(scope.units.get(labels[1]) ?? ""))) offset = 0;
  }
  for (const [i, match] of matches.entries()) {
    const g = match.groups;
    if (!g || match === size) continue;
    const symbol = /(?:[<>]=?|[≥≤])\s*$/u.exec(parts[i] ?? "");
    const operator = symbols.get(symbol?.[0].trim() ?? "");
    const metric = labels[i + offset] ?? undefined;
    const unit = g.unit ?? (g.prefix === "百分之" ? "%" : "比值");
    const value = decimalToken(g.value ?? g.ratio!);
    if (value === undefined) continue;
    const upperKey = quantityKey(value, unit);
    const from = g.from && decimalToken(g.from);
    const lowerUnit = g.fromUnit ?? unit;
    const lowerKey = from === undefined ? undefined : quantityKey(from, lowerUnit);
    if (countUnits.has(dimension(unit)) && !operator && !lowerKey && !metric) continue;
    if (lowerKey)
      values.push({
        key: lowerKey,
        family: dimension(canonicalFilterUnit(lowerUnit)),
        metric,
        pairedKey: upperKey,
        operator: "gte",
      });
    values.push({
      key: upperKey,
      family: dimension(canonicalFilterUnit(unit)),
      metric,
      operator: lowerKey ? "lte" : operator,
      ...(lowerKey ? { pairedKey: lowerKey } : {}),
    });
  }
  return values;
}

type CriterionSource = {
  kind: "quantity" | "positive_change" | "negative_change" | "inherit";
  excerpt?: string;
};
type SourcedCriterion = AnalysisCriterion & {source?: CriterionSource};
const isDirection = (c: SourcedCriterion) => c.source?.kind === "positive_change" || c.source?.kind === "negative_change";
const valueKey = (c: AnalysisCriterion) => quantityKey(c.value, c.unit);
const criterionKey = (c: AnalysisCriterion) => JSON.stringify([c.metric_ref, c.operator, valueKey(c)]);
const upper = (op: Operator) => op === "lt" || op === "lte";

export function planFilterCriteria(
  criteria: SourcedCriterion[],
  question: string,
  previousGroups: readonly AnalysisCriterion[][],
  preserveConditions: boolean,
  names: MetricNames,
  groups?: readonly number[][],
  comparisonMetrics: ReadonlySet<string> = new Set(),
  scope?: FilterScope,
  onInvalid?: (reason: string, missingPrevious?: boolean) => void,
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
    distinctCount(criteria, old.metric_ref) < distinctCount(previous, old.metric_ref))) {
    onInvalid?.("沿用筛选时缺少上轮条件。要重新筛选，请将 target_change.mode 改为 update，保留 base_ref 并用 topic 声明新条件。", true);
    return undefined;
  }

  const stated = statedThresholds(question, criteria, names, scope);
  if (!stated) return undefined;
  function matches(t: Threshold, c: SourcedCriterion) {
    if (t.key !== valueKey(c) || t.metric && t.metric !== c.metric_ref) return false;
    // 区间只核对两端方向，是否包含端点由模型按问意选择。
    if (t.operator) return t.pairedKey ? upper(t.operator) === upper(c.operator) : t.operator === c.operator;
    if (c.source?.kind === "quantity") return true;
    const prior = previous.filter(old => old.metric_ref === c.metric_ref);
    return !prior.length || prior.some(old => old.operator === c.operator);
  }
  function supports(t: Threshold, c: SourcedCriterion) {
    if (!matches(t, c)) return false;
    return t.metric || c.source?.kind === "quantity" || criteria.every(other =>
      isDirection(other) || other.source?.kind === "inherit" || dimension(canonicalFilterUnit(other.unit)) !== t.family ||
      c.metric_ref === other.metric_ref);
  }
  for (const c of criteria) {
    const inherited = previousKeys.has(criterionKey(c));
    if (c.source) {
      const {kind, excerpt} = c.source;
      // 增减方向由模型声明。零是正式变动值的符号边界，兼容旧调用的摘录不参与计算。
      if (isDirection(c)) {
        if (!question.trim() || !comparisonMetrics.has(c.metric_ref) || c.value !== "0" ||
            c.operator !== (kind === "positive_change" ? "gt" : "lt")) return undefined;
        continue;
      }
      if (!excerpt?.trim() || (kind === "inherit" && !question.includes(excerpt))) {
        onInvalid?.("source.excerpt 请摘录本轮原文中对应的数值门槛或沿用条件的依据。");
        return undefined;
      }
      if (kind === "inherit") {
        if (!inherited) return undefined;
        continue;
      }
      const quoted = statedThresholds(excerpt, criteria, names, scope)?.filter(t => matches(t, c));
      if (!quoted?.length) return undefined;
      const family = dimension(canonicalFilterUnit(c.unit));
      const soleMetric = criteria.every(other => other.metric_ref === c.metric_ref ||
        dimension(canonicalFilterUnit(other.unit)) !== family) &&
        stated.every(t => t.family !== family || !t.metric || t.metric === c.metric_ref);
      // 同量纲多指标以各自的原文摘录和正式目录核对。单一指标允许复述本题已有的共同名称。
      if (!soleMetric && !quoted.some(t => t.metric) && stated.some(t => t.family === family && t.metric))
        return undefined;
      if (!question.includes(excerpt) && !(soleMetric && (names.get(c.metric_ref) ?? []).some(term =>
        term && excerpt.startsWith(term) && question.includes(excerpt.slice(term.length))))) return undefined;
      // 重申父条件可以沿用原数；只摘一个旧数字时，不能遗漏本轮尚无条件承接的新值。
      if (inherited && !quoted.some(t => t.metric || t.operator) &&
          stated.some(t => t.family === dimension(canonicalFilterUnit(c.unit)) &&
            (!t.metric || t.metric === c.metric_ref) &&
            ![...criteria, ...previous].some(item => valueKey(item) === t.key))) return undefined;
    }
    if (stated.some(t => supports(t, c))) continue;
    if (!inherited || c.source || stated.some(t =>
      t.family === dimension(canonicalFilterUnit(c.unit)) && (!t.metric || t.metric === c.metric_ref) &&
      // 其余指标可由各自的已核实条件或此次显式摘录承接。
      !previous.some(old => !t.operator && valueKey(old) === t.key) &&
      !criteria.some(other => other !== c && supports(t, other)))) return undefined;
  }
  let result: SourcedCriterion[][];
  if (groups) {
    const indices = groups.flat();
    if (!groups.length || groups.some(group => !group.length) || indices.length !== criteria.length ||
        new Set(indices).size !== criteria.length ||
        indices.some(index => !Number.isInteger(index) || index < 1 || index > criteria.length)) {
      onInvalid?.("filter_groups 中每个条件序号从 1 开始且只能出现一次。求交集省略 filter_groups；仅比较各指标增减分布用 observe。");
      return undefined;
    }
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

  // 纯方向筛选没有数值摘录，只有已执行的旧值可作为背景，不能用零边界代替新增门槛。
  const directionOnly = criteria.every(isDirection);
  const required = stated.filter(t => t.operator || (directionOnly
    ? !previous.some(old => matches(t, old))
    : !previous.length && (t.metric || !criteria.some(c => c.source))));
  const used = new Set<string>();
  for (const t of required) {
    const binding = criteria.find(c => supports(t, c) && !used.has(criterionKey(c)));
    if (!binding) return undefined;
    used.add(criterionKey(binding));
  }

  // 显式区间是一条双边界条件；拆开会把区间外的机构也计入其中。
  for (const group of result) {
    if (group.some(c => stated.some(t => t.pairedKey && supports(t, c) &&
      !group.some(other => other.metric_ref === c.metric_ref && valueKey(other) === t.pairedKey &&
        upper(other.operator) !== upper(c.operator))))) return undefined;
  }
  return result.map(group => group.map(item => {
    const {metric_ref, operator, value, unit, basis} = item;
    if (basis === "sign" || isDirection(item))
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
