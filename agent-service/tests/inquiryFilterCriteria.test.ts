import { describe, expect, it } from "vitest";
import { planFilterCriteria } from "../src/inquiry/filterCriteria.js";
import type { AnalysisCriterion } from "../src/analysis/contracts.js";
const names = new Map([
  ["D", ["各项存款余额", "存款"]],
  ["L", ["各项贷款余额", "贷款"]],
  ["N", ["不良贷款率", "不良率"]],
]);
const deposit: AnalysisCriterion = { metric_ref: "D", operator: "gt", value: "5", unit: "亿元" };
const loan: AnalysisCriterion = { ...deposit, metric_ref: "L", value: "3" };
const rate: AnalysisCriterion = { metric_ref: "N", operator: "lt", value: "2", unit: "%" };
const check = (text: string, criteria: AnalysisCriterion[], previous: AnalysisCriterion[] = []) =>
  planFilterCriteria(criteria, text, [previous], true, names) !== undefined;
describe("筛选条件对应各自的原文与已核实条件", () => {
  it("比较方向和边界不能因为同一个数出现在原文就通过", () => {
    const question = "哪些机构存款超5亿且不良率不高于2%？";
    const inclusive = { ...rate, operator: "lte" } as const;
    expect(check(question, [deposit, inclusive])).toBe(true);
    expect(check(question, [deposit, rate])).toBe(false);
    expect(check(question, [deposit, { ...rate, operator: "gt" }])).toBe(false);
  });
  it("已经找到目录别名时仍需覆盖带所属词的上限条件", () => {
    const question = "存款超5亿元而且不良率的上限为2%";
    expect(check(question, [deposit])).toBe(false);
    expect(check(question, [deposit, { ...rate, operator: "lte" }])).toBe(true);
  });
  it("同量纲的两个门槛各自绑定到正式指标", () => {
    const question = "存款超过5亿且贷款超过3亿的有几家？";
    expect(check(question, [loan, deposit])).toBe(true);
    expect(
      check(question, [
        { ...loan, value: "5" },
        { ...deposit, value: "3" },
      ]),
    ).toBe(false);
  });
  it("区间共享末尾单位，不能只查询区间一侧", () => {
    const question = "各项存款余额在10到20亿元之间的有哪些？";
    const lo = { ...deposit, operator: "gte", value: "10" } as const;
    const hi = { ...deposit, operator: "lte", value: "20" } as const;
    expect(check(question, [hi, lo])).toBe(true);
    expect(check(question, [lo])).toBe(false);
    expect(
      check(question, [
        { ...lo, operator: "lte" },
        { ...hi, operator: "gte" },
      ]),
    ).toBe(false);
  });
  it("前轮机构与期间已核对后，保留原指标的完整条件", () => {
    expect(check("日期不变", [deposit, rate], [deposit, rate])).toBe(true);
    expect(check("日期不变", [deposit], [deposit, rate])).toBe(false);
    expect(check("日期不变", [{ ...deposit, operator: "lt" }, rate], [deposit, rate])).toBe(false);
  });
  it("只改上限时，同一指标已核实的下限仍有效", () => {
    const upper: AnalysisCriterion = { ...deposit, value: "30", operator: "lt" };
    const prior = [deposit, upper];
    const next = { ...upper, value: "25" };
    expect(check("把存款的上限改成25亿元", [deposit, next], prior)).toBe(true);
    expect(check("把存款的上限改成25亿元", [deposit, { ...next, operator: "gt" }], prior)).toBe(
      false,
    );
    expect(check("把存款的上限改成25亿元", [deposit, upper], prior)).toBe(false);
  });
  it("限定比较运算符的否定词改变开闭边界", () => {
    expect(check("不良率没有超过2%的机构", [{ ...rate, operator: "lte" }])).toBe(true);
    expect(check("不良率没有超过2%的机构", [{ ...rate, operator: "gt" }])).toBe(false);
    expect(check("不良率不到2%的机构", [rate])).toBe(true);
    expect(check("不良率不到2%的机构", [{ ...rate, operator: "gt" }])).toBe(false);
  });
  it("同量纲的两个正式指标没有可核实的名称关联时不靠数字位置认领", () => {
    const unmapped = new Map([
      ["D", ["正式指标甲"]],
      ["L", ["正式指标乙"]],
    ]);
    const text = "存款超过5亿且贷款超过3亿";
    expect(
      planFilterCriteria(
        [
          { ...deposit, value: "3" },
          { ...loan, value: "5" },
        ],
        text,
        [],
        false,
        unmapped,
      ),
    ).toBeUndefined();
  });
  it("不依靠目的文案或标点解释独立子问", () => {
    const q = "分别列出存款超过5亿的银行，同时列出贷款超过3亿的银行。";
    expect(check(q, [deposit])).toBe(true);
    expect(check(q, [loan])).toBe(true);
    expect(check(q, [{ ...loan, value: "5" }])).toBe(false);
  });
  it("数量前后可核对的正式名称都能绑定，不把其他分句的名称错绑过来", () => {
    const question = "超过5亿元的存款和超过3亿元的贷款，分别列出";
    expect(check(question, [deposit])).toBe(true);
    expect(check(question, [loan])).toBe(true);
    expect(planFilterCriteria([deposit, loan], question, [], true, names)).toEqual([
      [deposit],
      [loan],
    ]);
    expect(
      check(question, [
        { ...deposit, value: "3" },
        { ...loan, value: "5" },
      ]),
    ).toBe(false);
  });
  it("未明示符号的自然改写不会凭措辞被否决，缺失的数量仍不可用", () => {
    expect(check("筛出存款跨过5亿元门槛的机构", [deposit])).toBe(true);
    expect(check("筛出存款跨过5亿元门槛的机构", [{ ...deposit, value: "7" }])).toBe(false);
  });
  it("带数量级的户数按原量纲核对", () => {
    const refs = new Map([...names, ["C", ["客户数"]] as const]);
    const q = "存款超5亿且客户数至少3.2万户";
    const count: AnalysisCriterion = {
      metric_ref: "C",
      operator: "gte",
      value: "32000",
      unit: "户",
    };
    expect(planFilterCriteria([deposit, count], q, [], true, refs)).toEqual([[deposit, count]]);
    expect(
      planFilterCriteria([deposit, { ...count, value: "3.2" }], q, [], true, refs),
    ).toBeUndefined();
  });
  it("续问沿用已执行的独立条件组，明确改为同时满足时合为一个条件组", () => {
    const prior = [[deposit], [rate]];
    expect(planFilterCriteria([deposit, rate], "按原条件再查", prior, true, names)).toEqual(prior);
    expect(
      planFilterCriteria([deposit, rate], "改查存款超5亿元且不良率低于2%的", prior, true, names),
    ).toEqual([[deposit, rate]]);
  });
});
