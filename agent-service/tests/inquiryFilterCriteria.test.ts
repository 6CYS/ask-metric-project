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
  it("沿用摘录只认已执行父条件及其原文，不用历史门槛覆盖本次修改", () => {
    const parent = "存款超过5亿元且贷款超过5亿元，不良率低于2%";
    const executed = [[{...deposit, value: "500000000", unit: "元"}, rate]];
    const quote = (excerpt: string) => ({...deposit, source: {kind: "inherit" as const, excerpt}});
    const inherited = quote("存款超过5亿元");
    const text = "把不良率上限调至百分之三，剩余不动";
    const next = {...rate, value: "3", source: {kind: "quantity" as const, excerpt: "不良率上限调至百分之三"}};
    const plan = (item: typeof inherited, source?: string) =>
      planFilterCriteria([item, next], text, executed, false, names, undefined, undefined, source);
    expect(plan(inherited, parent)).toEqual([[deposit, {...rate, value: "3"}]]);
    expect(plan(inherited)).toBeUndefined();
    for (const item of [quote("贷款超过5亿元"), quote("存款高于5亿元"), quote("不良率低于2%"),
      {...inherited, operator: "gte" as const}, {...inherited, value: "5.01"}, {...inherited, unit: "万元"}])
      expect(plan(item, parent)).toBeUndefined();
    expect(planFilterCriteria([inherited, rate], "存款门槛改为7亿元", executed, false, names, undefined, undefined, parent)).toBeUndefined();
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
    expect(check(q, [deposit])).toBe(false);
    expect(check(q, [loan])).toBe(false);
    expect(planFilterCriteria([deposit, loan], q, [], true, names, [[1],[2]])).toEqual([[deposit],[loan]]);
    expect(check(q, [{ ...loan, value: "5" }])).toBe(false);
  });
  it.each(["低于0%", "不良率低于0%"])("一个指标的独立结果可省略重复的指标名称：%s", excerpt => {
    const question = "分别统计不良率高于10%的机构和低于0%的机构，各有多少家？";
    const high = {...rate, operator: "gt" as const, value: "10"};
    const low = {...rate, value: "0"};
    const quoted = (text: string) => ({kind: "quantity" as const, excerpt: text});
    const plan = (text: string) => planFilterCriteria(
      [{...high, source: quoted("不良率高于10%")}, {...low, source: quoted(text)}],
      question, [], false, names, [[1], [2]],
    );
    expect(plan(excerpt)).toEqual([[high], [low]]);
    for (const unsupported of ["存款低于0%", "虚构口径低于0%", "不良率高于0%", "不良率低于5%"]) {
      expect(plan(unsupported)).toBeUndefined();
    }
  });
  it("多个同量纲指标的独立名单不能从前一句借用指标归属", () => {
    const metrics = new Map([...names, ["F", ["关注率"]]]);
    const question = "先统计不良率高于10%的机构。再按关注率高于3%的机构和低于0%的机构分别计数。";
    const source = (excerpt: string) => ({kind: "quantity" as const, excerpt});
    const first = {...rate, operator: "gt" as const, value: "10", source: source("不良率高于10%")};
    const next = {...first, metric_ref: "F", value: "3", source: source("关注率高于3%")};
    for (const excerpt of ["不良率低于0%", "虚构口径低于0%", "低于0%"]) {
      const wrong = {...rate, value: "0", source: source(excerpt)};
      expect(planFilterCriteria([first, next, wrong], question, [], false, metrics, [[1], [2], [3]])).toBeUndefined();
    }
  });
  it("仅有一个已选正式指标时可复用同题摘录中的业务称呼", () => {
    const metrics = new Map([["R", ["个人活期存款余额较同期增幅", "个人活期存款余额"]]]);
    const text = "分别统计个人活期存款余额同比增幅高于10%的机构和低于0%的机构";
    const source = (excerpt: string) => ({kind: "quantity" as const, excerpt});
    const high = {...rate, metric_ref: "R", operator: "gt" as const, value: "10"};
    const low = {...rate, metric_ref: "R", value: "0"};
    const plan = (label: string) => planFilterCriteria([
      {...high, source: source("同比增幅高于10%")}, {...low, source: source(label + "低于0%")},
    ], text, [], false, metrics, [[1], [2]]);
    expect(plan("同比增幅")).toEqual([[high], [low]]);
    expect(plan("客群增幅")).toBeUndefined();
  });
  it("数量前后可核对的正式名称都能绑定，不把其他分句的名称错绑过来", () => {
    const question = "超过5亿元的存款和超过3亿元的贷款，分别列出";
    expect(check(question, [deposit])).toBe(false);
    expect(check(question, [loan])).toBe(false);
    expect(planFilterCriteria([deposit, loan], question, [], true, names, [[1],[2]])).toEqual([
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
      planFilterCriteria([deposit, rate], "改查存款超5亿元且不良率低于2%的", prior, true, names, [[1,2]]),
    ).toEqual([[deposit, rate]]);
  });

  it("已核实门槛可随新日期重申，不能拿其他指标或反向条件的摘录替代", () => {
    const q = "改看六月末：存款超过5亿元，贷款低于5亿元";
    const first = {...deposit, source: {kind: "quantity" as const, excerpt: "存款超过5亿元"}};
    const second = {...loan, operator: "lt" as const, value: "5",
      source: {kind: "quantity" as const, excerpt: "贷款低于5亿元"}};
    const prior = [[deposit, {...loan, operator: "lt" as const, value:"5"}]];
    expect(planFilterCriteria([first, second], q, prior, true, names)).toEqual(prior);
    expect(planFilterCriteria([{...first, source:second.source}, second], q, prior, true, names)).toBeUndefined();
    expect(planFilterCriteria([{...first, source:{kind:"quantity",excerpt:"低于5亿元"}}, second],
      q, prior, true, names)).toBeUndefined();
  });

  it("显式分组覆盖每项条件，区间的两个端点属于同一子问", () => {
    const q = "存款在10至20亿元之间，贷款超过3亿元";
    const lower = {...deposit, operator:"gte" as const, value:"10"};
    const higher = {...deposit, operator:"lte" as const, value:"20"};
    const criteria = [lower, higher, loan];
    expect(planFilterCriteria(criteria,q,[],false,names,[[3],[1,2]])).toEqual([[loan],[lower,higher]]);
    for (const groups of [[[1,2]],[[1,2],[2]],[[1],[2,3]],[[1,2],[4]],[[],[1,2,3]]])
      expect(planFilterCriteria(criteria,q,[],false,names,groups)).toBeUndefined();
  });
});
