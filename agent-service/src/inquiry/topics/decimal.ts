/** 比较精确十进制，不把大额金额转成浮点数；格式与指数范围在这里收敛。 */
function decimal(raw: string): { value: bigint; scale: number } {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(raw);
  if (!match || raw.length > 220) throw new Error("主题事实不是有效十进制数");
  const fraction = match[3] ?? "",
    exponent = Number(match[4] ?? 0);
  if (Math.abs(exponent) > 200 || fraction.length > 200) throw new Error("主题事实精度超出范围");
  const scale = fraction.length - exponent;
  if (Math.abs(scale) > 200) throw new Error("主题事实精度超出范围");
  const value = BigInt(`${match[1] === "-" ? "-" : ""}${match[2]}${fraction}`);
  return { value: scale < 0 ? value * 10n ** BigInt(-scale) : value, scale: Math.max(0, scale) };
}
/** 对账用原始金额核实明细中的截整展示，包括科学记数法和负数。 */
export function truncatedInteger(raw: string): string {
  const {value, scale} = decimal(raw);
  return String(value / 10n ** BigInt(scale));
}
export function compareDecimal(left: string, right: string): number {
  const a = decimal(left),
    b = decimal(right),
    scale = Math.max(a.scale, b.scale);
  const delta = a.value * 10n ** BigInt(scale - a.scale) - b.value * 10n ** BigInt(scale - b.scale);
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
}
/** 只核对已经签发的固定算式，与后端 Decimal 的 60 位有效数字、半入舍入一致。 */
export function matchesCalculation(name: string, formula: string | undefined, inputs: string[], output: string): boolean {
  const formulas = new Map([
    ["difference","current-base"], ["amount_difference","current-base"],
    ["reconcile","current-base-check"], ["amount_ratio","current/base"], ["change_rate","(current-base)/base"],
  ]);
  if (!formula || formulas.get(name) !== formula || inputs.length !== (name === "reconcile" ? 3 : 2)) return false;
  try {
    const terms = inputs.map(decimal);
    const scale = Math.max(...terms.map(term => term.scale));
    const [left, right, check = 0n] = terms.map(term => term.value * 10n ** BigInt(scale - term.scale));
    if (left === undefined || right === undefined) return false;
    const result = decimal(output);
    const ratio = name === "change_rate" || name === "amount_ratio";
    // 复合公式中间的减法也受 Python Decimal 上下文精度限制。
    const difference = left - right;
    const step = 10n ** BigInt(Math.max(0, difference.toString().replace("-", "").length - 60));
    const subtotal = (difference + (difference < 0n ? -1n : 1n) * (step / 2n)) / step * step;
    const numerator = name === "amount_ratio" ? left : subtotal - check;
    const denominator = ratio ? right : 10n ** BigInt(scale);
    if (!denominator) return false;
    if (!numerator) return !result.value;
    const absolute = (value: bigint) => value < 0n ? -value : value;
    const top = absolute(numerator), bottom = absolute(denominator);
    const shift = 60 + bottom.toString().length - top.toString().length;
    const dividend = top * 10n ** BigInt(Math.max(0, shift));
    let divisor = bottom * 10n ** BigInt(Math.max(0, -shift));
    const correction = dividend >= divisor * 10n ** 60n ? 1 : 0;
    if (correction) divisor *= 10n;
    const rounded = (dividend * 2n + divisor) / (divisor * 2n);
    const position = result.scale - shift + correction;
    const expected = (numerator < 0n) === (denominator < 0n) ? rounded : -rounded;
    return result.value * 10n ** BigInt(Math.max(0, -position)) === expected * 10n ** BigInt(Math.max(0, position));
  } catch {return false;}
}

export function changeDirection(value: string): "decrease" | "increase" | "unchanged" {
  const sign = compareDecimal(value, "0");
  return sign < 0 ? "decrease" : sign > 0 ? "increase" : "unchanged";
}
