import type { AnalysisCriterion } from "../analysis/contracts.js";
import { compareDecimal } from "./topics/decimal.js";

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
  ["万亿元", 12],
  ["%", -2],
  ["比值", 0],
]);
const countUnits = new Set(["个", "户", "人", "笔", "家", "张", "台", "次", "天"]);
const countScales = new Map<string, number>(
  [...countUnits].flatMap((unit) => [[`万${unit}`, 4] as const, [`亿${unit}`, 8] as const]),
);
const dimension = (unit: string): string =>
  ["元", "万元", "亿元", "万亿元"].includes(unit)
    ? "金额"
    : ["%", "比值"].includes(unit)
      ? "比率"
      : countScales.has(unit)
        ? unit.slice(1)
        : unit;

// 比较十进制有效位与指数，不将金额或比例送入浮点数。例：1亿元与100000000元完全相等。
function quantityKey(value: string, inputUnit: string): string {
  const unit = canonicalFilterUnit(inputUnit);
  const [whole = "", fraction = ""] = value.replaceAll(",", "").replace(/^[+-]/, "").split(".");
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
  const [whole = "", fraction] = token
    .replace(/^负/, "")
    .replaceAll("两", "二")
    .replaceAll("〇", "零")
    .split("点");
  let value: string;
  if (/[十百千]/.test(whole)) {
    let total = 0,
      digit = 0,
      previous = 10000;
    for (const c of whole) {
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
    if (digit && previous >= 100 && !whole.includes("零")) return undefined;
    value = String(total + digit);
  } else value = [...whole].map((c) => digits.indexOf(c)).join("");
  return (
    (token.startsWith("负") ? "-" : "") +
    value +
    (fraction ? "." + [...fraction].map((c) => digits.indexOf(c)).join("") : "")
  );
}

type Operator = AnalysisCriterion["operator"];
type MetricNames = ReadonlyMap<string, readonly string[]>;

type CriterionSource = {
  kind: "include" | "exclude" | "positive_change" | "negative_change" | "inherit";
  excerpt: string;
  metric_name?: string;
};
type SourcedCriterion = AnalysisCriterion & { source?: CriterionSource };
const complement: Record<Operator, Operator> = { gt: "lte", gte: "lt", lt: "gte", lte: "gt" };
const reversed: Record<Operator, Operator> = { gt: "lt", gte: "lte", lt: "gt", lte: "gte" };
const symbols = new Map<string, Operator>([
  [">", "gt"],
  [">=", "gte"],
  ["≥", "gte"],
  ["<", "lt"],
  ["<=", "lte"],
  ["≤", "lte"],
]);
interface Quantity {
  start: number;
  end: number;
  key: string;
  family: string;
  symbol?: Operator;
  operand?: { start: number; end: number };
  interval?: { start: number; side: "lower" | "upper" };
}

// 只解析原文中可逐字核实的数值记法。开闭、方向及集合排除由工具调用方一次表达。
function quantities(text: string, criteria: AnalysisCriterion[]) {
  const units = new Set([
    "万亿元",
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
  const start = "(?<![\\d.+\\-eE" + digits + "十百千万亿负])(?<!\\d,)";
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

  const values: Quantity[] = [];
  for (const match of text.matchAll(expression)) {
    const g = match.groups ?? {};
    const value = decimalToken(g.ratio ?? g.value ?? "");
    const unit = g.unit ?? (g.prefix === "百分之" ? "%" : "比值");
    if (!value) return;
    const span = {
      start: match.index,
      end: match.index + match[0].length,
      family: dimension(canonicalFilterUnit(unit)),
    };
    const before = /(?:[<>]=?|[≥≤])\s*$/u.exec(text.slice(0, span.start));
    const after = /^\s*(?:[<>]=?|[≥≤])/u.exec(text.slice(span.end));
    const left = symbols.get(before?.[0].trim() ?? "");
    const right = symbols.get(after?.[0].trim() ?? "");
    if (g.from) {
      const from = decimalToken(g.from);
      const fromUnit = g.fromUnit ?? unit;
      if (!from || left || right || dimension(canonicalFilterUnit(fromUnit)) !== span.family)
        return;
      values.push({
        ...span,
        key: quantityKey(from, fromUnit),
        interval: { start: span.start, side: "lower" },
      });
      values.push({
        ...span,
        key: quantityKey(value, unit),
        interval: { start: span.start, side: "upper" },
      });
      continue;
    }
    if (left && right) return;
    const symbol = right ? reversed[right] : left;
    const previous = values.at(-1);
    const token: Quantity = {
      ...span,
      key: quantityKey(value, unit),
      ...(symbol ? { symbol } : {}),
    };
    // 保存比较符另一侧的操作数位置。摘录可以缩短这个区间，不能跨过相邻数值借用别处的名称。
    if (before) token.operand = { start: previous?.end ?? 0, end: before.index };
    if (after) token.operand = { start: span.end + after[0].length, end: text.length };
    values.push(token);
  }
  for (const [index, token] of values.entries()) {
    const operand = token.operand;
    if (!operand) continue;
    const leftSide = operand.end <= token.start;
    if (!leftSide) operand.end = values[index + 1]?.start ?? text.length;
    const parts = text.slice(operand.start, operand.end).split(/[<>=≥≤,;。!?\n]/u);
    if (leftSide) operand.start = operand.end - (parts.at(-1)?.length ?? 0);
    else operand.end = operand.start + (parts[0]?.length ?? 0);
    // 两个比较式共用同一个操作数区间，才构成 a < X ≤ b 这样的连续约束。
    const previous = values[index - 1];
    if (
      previous?.symbol &&
      token.symbol &&
      previous.operand?.start === operand.start &&
      previous.operand.end === operand.end
    ) {
      if (
        !text.slice(operand.start, operand.end).trim() ||
        previous.family !== token.family ||
        upper(previous.symbol) === upper(token.symbol)
      )
        return;
      previous.interval = {
        start: previous.start,
        side: upper(previous.symbol) ? "upper" : "lower",
      };
      token.interval = { start: previous.start, side: upper(token.symbol) ? "upper" : "lower" };
    }
  }
  return values;
}

const valueKey = (c: AnalysisCriterion) => quantityKey(c.value, c.unit);
const criterionKey = (c: AnalysisCriterion) =>
  JSON.stringify([c.metric_ref, c.operator, valueKey(c)]);
const upper = (op: Operator) => op === "lt" || op === "lte";

/** 定性条件的方向由模型按原问提交。只核验正式比较口径、零边界和连续出处，不猜测省略的字。 */
function filterDirectionIssue(
  c: SourcedCriterion,
  question: string,
  comparisonMetrics: ReadonlySet<string>,
) {
  const source = c.source;
  if (source?.kind !== "positive_change" && source?.kind !== "negative_change") return;
  if (!comparisonMetrics.has(c.metric_ref))
    return { field: "metric_ref", message: "请使用正式比较指标，增幅还须有已确认的比例编码。" };
  if (c.value !== "0" || c.operator !== (source.kind === "positive_change" ? "gt" : "lt"))
    return {
      field: c.value !== "0" ? "value" : "operator",
      message: "定性方向使用零边界，positive_change 对应 gt，negative_change 对应 lt。",
    };
  if (!source.excerpt.trim() || !question.includes(source.excerpt))
    return {
      field: "source.excerpt",
      message:
        "source.excerpt 与本轮原文不一致。请逐字摘录对应的连续变化短语，保留限定词，不拼接指标名。只修正摘录，沿用已声明的机构、期间和其余条件。",
    };
}

// 只比对调用方显式绑定的目录名称。正式全称优先于别名，同名且无唯一归属时要求重新确认。
function namedMetric(name: string, names: MetricNames) {
  const exact = [...names].filter(([, terms]) => terms[0] === name);
  const owners = exact.length ? exact : [...names].filter(([, terms]) => terms.includes(name));
  return owners.length === 1 ? owners[0]?.[0] : undefined;
}

// 短名的这一处必须独立出现。按整段原问检查更长的目录名，不能靠截短摘录改变指标身份。
function hasCatalogName(
  text: string,
  start: number,
  end: number,
  name: string,
  ref: string,
  names: MetricNames,
) {
  const term = name.normalize("NFKC");
  if (!term) return false;
  const longer = [...names.values()]
    .flat()
    .filter((candidate) => candidate.length > name.length && candidate.includes(name));
  for (
    let at = text.indexOf(term, start);
    at >= 0 && at + term.length <= end;
    at = text.indexOf(term, at + 1)
  ) {
    const embedded = longer.some((candidate) => {
      const full = candidate.normalize("NFKC");
      const from = text.indexOf(full, Math.max(0, at + term.length - full.length));
      return from >= 0 && from <= at && namedMetric(candidate, names) !== ref;
    });
    if (!embedded) return true;
  }
  return false;
}

const sameDimensionCondition = (c: SourcedCriterion, criteria: SourcedCriterion[]) =>
  criteria.some(
    (other) =>
      other.metric_ref !== c.metric_ref &&
      dimension(canonicalFilterUnit(other.unit)) === dimension(canonicalFilterUnit(c.unit)) &&
      (other.source?.kind === "include" || other.source?.kind === "exclude"),
  );

// 准入和纠正回执共用同一份判据。一次指出各项出处问题，不回显用户原文。
export function filterSourceIssues(
  criteria: SourcedCriterion[],
  question: string,
  names: MetricNames,
  comparisonMetrics: ReadonlySet<string>,
) {
  const issues: { criterion: number; field: string; reason: string; message: string }[] = [];
  const text = question.normalize("NFKC");
  for (const [index, c] of criteria.entries()) {
    const criterion = index + 1;
    const source = c.source;
    if (source?.kind !== "include" && source?.kind !== "exclude") {
      const direction = filterDirectionIssue(c, question, comparisonMetrics);
      if (direction) issues.push({ criterion, ...direction, reason: "invalid_direction_source" });
      continue;
    }
    const excerpt = source.excerpt.normalize("NFKC");
    const start = text.indexOf(excerpt);
    if (!excerpt.trim() || start < 0)
      issues.push({
        criterion,
        field: "source.excerpt",
        reason: "not_found",
        message: "source.excerpt 未匹配本轮连续原文，不要改写或拼接。",
      });
    else if (text.indexOf(excerpt, start + 1) >= 0)
      issues.push({
        criterion,
        field: "source.excerpt",
        reason: "ambiguous",
        message: "source.excerpt 在原文中出现多次，请补足可唯一定位的上下文。",
      });
    const name = source.metric_name;
    if (!name && sameDimensionCondition(c, criteria))
      issues.push({
        criterion,
        field: "source.metric_name",
        reason: "missing",
        message: "缺少 source.metric_name，请填写摘录中对应的目录名。",
      });
    if (
      name &&
      (namedMetric(name, names) !== c.metric_ref ||
        !source.excerpt.includes(name) ||
        (start >= 0 &&
          !hasCatalogName(text, start, start + excerpt.length, name, c.metric_ref, names)))
    )
      issues.push({
        criterion,
        field: "source.metric_name",
        reason: "mismatch",
        message: "source.metric_name 须在摘录中出现并唯一对应所选正式指标。",
      });
  }
  return issues;
}

function within(text: string, excerpt: string, stated: Quantity[]) {
  const start = text.indexOf(excerpt);
  if (!excerpt.trim() || start < 0 || text.indexOf(excerpt, start + 1) >= 0) return [];
  return stated.filter((t) => t.start >= start && t.end <= start + excerpt.length);
}

// 同一名单内的交集必须非空。严格边界与相等值相遇时不可入选，不同名单不互相约束。
function feasible(group: AnalysisCriterion[]) {
  const normalized = (c: AnalysisCriterion) =>
    c.value + "e" + (scales.get(c.unit) ?? countScales.get(c.unit) ?? 0);
  for (const lower of group) {
    if (upper(lower.operator)) continue;
    for (const higher of group) {
      if (higher.metric_ref !== lower.metric_ref || !upper(higher.operator)) continue;
      if (dimension(lower.unit) !== dimension(higher.unit)) return false;
      const order = compareDecimal(normalized(lower), normalized(higher));
      if (order > 0 || (order === 0 && (lower.operator === "gt" || higher.operator === "lt")))
        return false;
    }
  }
  return true;
}

function grouped(
  criteria: AnalysisCriterion[],
  groups: readonly number[][] | undefined,
  previous: readonly AnalysisCriterion[][],
) {
  const result: AnalysisCriterion[][] = [];
  if (groups) {
    const used = new Set<number>();
    for (const group of groups) {
      const next: AnalysisCriterion[] = [];
      for (const index of group) {
        const c = criteria[index - 1];
        if (!c || used.has(index)) return;
        next.push(c);
        used.add(index);
      }
      if (!next.length) return;
      result.push(next);
    }
    if (used.size !== criteria.length) return;
  } else if (previous.length > 1) {
    for (const c of criteria) {
      const exact = previous.filter((group) =>
        group.some((old) => criterionKey(old) === criterionKey(c)),
      );
      const matches = exact.length
        ? exact
        : previous.filter((group) =>
            group.some(
              (old) => old.metric_ref === c.metric_ref && upper(old.operator) === upper(c.operator),
            ),
          );
      const [match, other] = matches;
      if (!match || other) return;
      (result[previous.indexOf(match)] ??= []).push(c);
    }
    if (result.filter(Boolean).length !== previous.length) return;
  } else result.push(criteria);
  if (
    result.some(
      (group) => new Set(group.map(criterionKey)).size !== group.length || !feasible(group),
    )
  )
    return;
  return result;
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
  context: readonly string[] = [],
): AnalysisCriterion[][] | undefined {
  if (!criteria.length || filterSourceIssues(criteria, question, names, comparisonMetrics).length)
    return;
  const previous = previousGroups.flat();
  const text = question.normalize("NFKC");
  const stated = quantities(text, criteria);
  if (!stated) return;
  const owners = new Map<Quantity, SourcedCriterion[]>();
  const resolved: AnalysisCriterion[] = [];
  const ranges = new Map<AnalysisCriterion, Quantity>();
  const excerpts = new Map<AnalysisCriterion, Quantity[]>();
  for (const c of criteria) {
    const { metric_ref, operator, value, unit, source } = c;
    const inherited = previous.find((old) => criterionKey(old) === criterionKey(c));
    if (!source || source.kind === "inherit") {
      if (!inherited) return;
      if (source && !question.includes(source.excerpt)) {
        if (
          !parentQuestion ||
          !source.metric_name ||
          namedMetric(source.metric_name, names) !== metric_ref ||
          !source.excerpt.includes(source.metric_name)
        )
          return;
        const parent = parentQuestion.normalize("NFKC");
        const tokens = within(
          parent,
          source.excerpt.normalize("NFKC"),
          quantities(parent, previous) ?? [],
        );
        if (!tokens.some((t) => t.key === valueKey(c))) return;
      }
      if (source && !source.excerpt.trim()) return;
      resolved.push({
        metric_ref,
        operator,
        value,
        unit,
        ...(inherited.basis ? { basis: inherited.basis } : {}),
      });
      continue;
    }
    if (source.kind === "positive_change" || source.kind === "negative_change") {
      resolved.push({ metric_ref, operator, value, unit: "原值", basis: "sign" });
      continue;
    }
    if (source.kind !== "include" && source.kind !== "exclude") return;
    const excerpt = source.excerpt.normalize("NFKC");
    const visible = within(text, excerpt, stated);
    const start = text.indexOf(excerpt);
    const tokens = visible.filter((t) => {
      if (t.key !== valueKey(c) || (t.symbol && t.symbol !== operator)) return false;
      if (!t.operand) return true;
      const exact = namedMetric(text.slice(t.operand.start, t.operand.end).trim(), names);
      if (exact && exact !== metric_ref) return false;
      if (!source.metric_name) {
        const { start: from, end } = t.operand;
        const operand = text.slice(from, end);
        const mentioned =
          names.get(metric_ref)?.filter((name) => name && operand.includes(name)) ?? [];
        return (
          !mentioned.length ||
          mentioned.some((name) => hasCatalogName(text, from, end, name, metric_ref, names))
        );
      }
      return hasCatalogName(
        text,
        Math.max(start, t.operand.start),
        Math.min(start + excerpt.length, t.operand.end),
        source.metric_name,
        metric_ref,
        names,
      );
    });
    const [token] = tokens;
    if (!token) return;
    if (!token.interval && text.slice(token.start, token.end) === excerpt.trim()) return;
    if (
      token.interval &&
      (tokens.length !== 1 ||
        source.kind === "exclude" ||
        upper(operator) !== (token.interval.side === "upper"))
    )
      return;
    // 一个排除集合只能对应单条条件。区间或共享多项的整体补集不能编译为逐项取补的交集。
    if (source.kind === "exclude" && visible.length !== 1) return;
    const bound = {
      metric_ref,
      operator: source.kind === "exclude" ? complement[operator] : operator,
      value,
      unit,
    };
    for (const t of tokens) {
      const assigned = owners.get(t) ?? [];
      if (
        assigned.some(
          (old) =>
            source.kind === "exclude" ||
            old.source?.kind === "exclude" ||
            old.operator !== operator ||
            old.metric_ref === metric_ref,
        )
      )
        return;
      owners.set(t, [...assigned, c]);
    }
    resolved.push(bound);
    if (token.interval) ranges.set(bound, token);
    if (sameDimensionCondition(c, criteria) && !token.operand)
      excerpts.set(
        bound,
        visible.filter((t) => t.family === token.family),
      );
  }
  // 无显式比较式时，不同指标的独立阈值须各自摘录，共用同一个阈值时可共用摘录。
  for (const [bound, tokens] of excerpts) {
    if (
      tokens.some(
        (t) =>
          owners.get(t)?.some((other) => other.metric_ref !== bound.metric_ref) &&
          !owners.get(t)?.some((other) => other.metric_ref === bound.metric_ref),
      )
    )
      return;
  }
  const covered = new Set(owners.keys());
  // 背景或展示数量须有原文出处，不从提问措辞推断其用途。
  for (const raw of context) {
    const excerpt = raw.normalize("NFKC");
    const tokens = within(text, excerpt, stated);
    if (
      !tokens.length ||
      tokens.some(
        (t) =>
          covered.has(t) || t.interval || t.symbol || text.slice(t.start, t.end) === excerpt.trim(),
      )
    )
      return;
    tokens.forEach((t) => covered.add(t));
  }
  if (stated.some((t) => !covered.has(t))) return;
  const result = grouped(resolved, groups, preserveConditions ? previousGroups : []);
  if (!result) return;
  if (preserveConditions) {
    // 修改某个门槛不能吞掉另一侧边界或原来的其他指标。
    for (const old of previous) {
      const count = (list: AnalysisCriterion[]) =>
        list.filter(
          (c) => c.metric_ref === old.metric_ref && upper(c.operator) === upper(old.operator),
        ).length;
      if (count(resolved) < count(previous)) return;
    }
  }
  for (const group of result) {
    for (const c of group) {
      const t = ranges.get(c);
      if (
        t &&
        !group.some(
          (other) =>
            other.metric_ref === c.metric_ref &&
            other !== c &&
            upper(other.operator) !== upper(c.operator) &&
            ranges.get(other)?.interval?.start === t.interval?.start,
        )
      )
        return;
    }
  }
  return result;
}
