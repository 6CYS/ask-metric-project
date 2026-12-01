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

function statedQuantities(question: string, units: Set<string>): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const text = question.normalize("NFKC");
  const chineseDigits = "零〇一二两三四五六七八九";
  const number = `(?<![\\d.,+\\-eE${chineseDigits}十百千万亿负])([+-]?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|负?[${chineseDigits}十百千]+(?:点[${chineseDigits}]+)?)`;
  const remember = (token: string, u: string) => {
    const n = decimalToken(token);
    if (!n) return;
    const unit = canonicalFilterUnit(u);
    const family = dimension(unit);
    let mentioned = found.get(family);
    if (!mentioned) found.set(family, (mentioned = new Set()));
    mentioned.add(quantityKey(n.replace(/^\+/, ""), unit));
  };
  // 这里只定位用户明示的数量和单位，指标、比较方向和查询目标仍由语义计划提供。
  const families = new Set([...units].map(dimension));
  const suffixes = new Set([
    ...units,
    ...(families.has("金额") ? ["亿元", "亿", "万元", "万", "元"] : []),
    ...(families.has("比率") ? ["%", "比值"] : []),
  ]);
  const suffix = [...suffixes]
    .sort((a, b) => b.length - a.length)
    .map((unit) =>
      ["亿", "万"].includes(unit)
        ? unit + "(?![元名户笔家位个人张台次天万亿美欧港])"
        : unit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("|");
  // 区间两端可以共用末尾单位；只在完整数量区间内共享，不跨分句推断。
  const range = new RegExp(number + "\\s*(?:至|到|~|～|—)\\s*" + number + "\\s*(" + suffix + ")", "gu");
  for (const match of text.matchAll(range)) {
    remember(match[1]!, match[3]!);
    remember(match[2]!, match[3]!);
  }
  for (const match of text.matchAll(new RegExp(number + "\\s*(" + suffix + ")", "gu")))
    remember(match[1]!, match[2]!);
  for (const [prefix, unit] of [
    ["百分之", "%"],
    ["比值", "比值"],
  ] as const) {
    if (!families.has(dimension(unit))) continue;
    for (const match of text.matchAll(new RegExp(prefix + "\\s*" + number, "gu")))
      remember(match[1]!, unit);
  }
  return found;
}

type CriterionSource = { kind: "quantity" | "positive_change" | "negative_change" | "inherit"; excerpt: string };
type SourcedCriterion = AnalysisCriterion & {source?: CriterionSource};

export function filterCriteriaGrounded(
  criteria: SourcedCriterion[],
  question: string,
  previous: readonly AnalysisCriterion[],
  preserveConditions: boolean,
  comparisonMetrics: ReadonlySet<string>,
): boolean {
  const key = (c: AnalysisCriterion) => quantityKey(c.value, c.unit);
  // 同一指标的上下界是两条条件；等价单位或重复传输同一边界都只能计一次。
  const bounds = (items: readonly AnalysisCriterion[], ref: string) =>
    new Set(items.filter(c => c.metric_ref === ref).map(c => JSON.stringify([c.operator, key(c)])));
  if (preserveConditions && previous.some(old =>
    bounds(criteria, old.metric_ref).size < bounds(previous, old.metric_ref).size)) return false;
  const units = new Set(criteria.map((item) => canonicalFilterUnit(item.unit)));
  const stated = statedQuantities(question, units);
  const currentKeys = new Set(criteria.map(key));
  const previousKeys = new Set(previous.map(key));
  return criteria.every(item => {
    const family = dimension(canonicalFilterUnit(item.unit));
    const value = key(item);
    const inherited = previous.some(old => old.metric_ref === item.metric_ref &&
      old.operator === item.operator && key(old) === value);
    if (item.source) {
      const {kind, excerpt} = item.source;
      if (!excerpt.trim() || !question.includes(excerpt)) return false;
      if (kind === "inherit") return inherited;
      // 明示的新值与继承是两种业务操作；不能把原先的数额摘出来当成替换值。
      if (inherited) return false;
      if (kind !== "quantity") {
        // 增减的零边界来自正式比较指标与本轮语义选择；原始余额等水平指标不能借用。
        return comparisonMetrics.has(item.metric_ref) && item.value === "0" &&
          item.operator === (kind === "positive_change" ? "gt" : "lt");
      }
      // 摘录不能截去同一数字的前导位或负号，阈值还须在完整原文中独立成立。
      return stated.get(family)?.has(key(item)) === true &&
        statedQuantities(excerpt, new Set([item.unit])).get(family)?.has(key(item)) === true;
    }
    // 旧参数没有标注阈值来源。单一明示值可直接绑定；多值歧义交给模型补充摘录或声明继承。
    const mentioned = stated.get(family);
    if (!mentioned?.size) return inherited;
    if (inherited) {
      if (mentioned.has(value)) return mentioned.size === 1;
      return [...mentioned].every(other => currentKeys.has(other) || previousKeys.has(other));
    }
    return mentioned.size === 1 && mentioned.has(value);
  });
}
