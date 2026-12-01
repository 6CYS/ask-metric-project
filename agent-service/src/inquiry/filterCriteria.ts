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

export function filterCriteriaGrounded(
  criteria: AnalysisCriterion[],
  question: string,
  previous: readonly AnalysisCriterion[],
  preserveConditions: boolean,
): boolean {
  // 同目标只调整某一项时不能悄悄丢掉其余指标；新目标没有继承的条件。
  if (
    preserveConditions &&
    previous.some(
      (old) =>
        criteria.filter((c) => c.metric_ref === old.metric_ref).length <
        previous.filter((c) => c.metric_ref === old.metric_ref).length,
    )
  )
    return false;
  const units = new Set(criteria.map((item) => canonicalFilterUnit(item.unit)));
  const stated = statedQuantities(question, units);
  const key = (c: AnalysisCriterion) => quantityKey(c.value, c.unit);
  return criteria.every((item) => {
    const mentioned = stated.get(dimension(canonicalFilterUnit(item.unit)));
    if (mentioned?.has(key(item))) return true;
    // 同量纲的新阈值不能被旧条件悄悄替换；其他指标确实沿用的阈值仍可保留。
    if (mentioned && [...mentioned].some((value) => !criteria.some((c) => key(c) === value)))
      return false;
    return previous.some(
      (old) =>
        old.metric_ref === item.metric_ref &&
        old.operator === item.operator &&
        key(old) === key(item),
    );
  });
}
