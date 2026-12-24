import { Type, type Static } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";

const operator = Type.Union([
  Type.Literal("select"), Type.Literal("difference"), Type.Literal("union"),
  Type.Literal("intersection"), Type.Literal("contains"), Type.Literal("compare"),
]);
const source = Type.String({
  pattern: "^(authorized|named|previous_(result|confirmed|excluded|base)|h[1-3][.](result|confirmed|excluded|base))$",
  description: "authorized 为账号全量，named 为本轮 org_names。previous_result 是上次完整集合，previous_confirmed 仅取上轮已确认部分，previous_base 原范围，previous_excluded 已排除。更早集合只用上下文列出的 hN 引用。",
});
export const scopeOperation = Type.Object({
  operator, left: source, right: Type.Optional(source),
}, {
  additionalProperties: false,
  description: "集合追问优先用此参数，省略 org_scope。select 只填 left。difference 从左剔除右，union 合并，intersection 求共同成员，contains 检查右侧是否在左侧，compare 比较左右。只要家数设 summary_only。",
});
export type ScopeOperation = Static<typeof scopeOperation>;
const members = Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true, maxItems: 1000 });
export const calculationSchema = Type.Object({ operator, left: members, right: members });
export type Calculation = Static<typeof calculationSchema>;

// 只有本轮目录和通过重新鉴权的历史回执能提供编码，模型只选择集合引用。
export function resolveOperands(
  operation: ScopeOperation, authorized: string[], history: ReadonlyMap<string, string[]>, named?: string[],
): Calculation | undefined {
  if (!Check(scopeOperation, operation) || (operation.operator === "select") !== !operation.right ||
      (operation.left === "named" || operation.right === "named") !== !!named?.length) return;
  const allowed = new Set(authorized);
  const resolve = (source: string) => {
    if (source === "authorized") return [...allowed];
    if (source === "named") return named;
    return history.get(source.replace(/^previous_/u, "h1."));
  };
  const left = resolve(operation.left), right = operation.right ? resolve(operation.right) : [];
  if (!left || !right || ![...left, ...right].every(code => allowed.has(code))) return;
  return { operator: operation.operator, left, right };
}

export function calculateScope({ operator, left, right }: Calculation) {
  const a = new Set(left), b = new Set(right);
  const common = left.filter(code => b.has(code));
  const onlyLeft = left.filter(code => !b.has(code));
  const onlyRight = right.filter(code => !a.has(code));
  // 询问是否包含或对比差异不改变后续沿用的左侧集合。
  const result = operator === "union" ? [...left, ...onlyRight]
    : operator === "intersection" ? common : operator === "difference" ? onlyLeft : left;
  return { result, common, onlyLeft, onlyRight };
}

export function scopeFacts(calculation: Calculation, names: ReadonlyMap<string, string>, summary: boolean) {
  const { operator, left, right } = calculation;
  const { result, common, onlyRight, onlyLeft } = calculateScope(calculation);
  const describe = (codes: string[]) => ({
    count: codes.length, ...(!summary ? { organizations: codes.map(code => names.get(code)) } : {}),
  });
  const facts = { operator, base_count: left.length, operand_count: right.length, result_count: result.length };
  switch (operator) {
    case "contains":
      return { ...facts, included: describe(common), not_in_set: describe(onlyRight), remaining_count: onlyLeft.length };
    case "compare":
      return { ...facts, shared: describe(common), only_left: describe(onlyLeft), only_right: describe(onlyRight) };
    case "difference": return { ...facts, removed: describe(common) };
    case "union": return { ...facts, added: describe(onlyRight) };
    default: return facts;
  }
}
