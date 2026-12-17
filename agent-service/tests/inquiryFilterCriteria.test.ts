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
const check = (
  text: string,
  criteria: Parameters<typeof planFilterCriteria>[0],
  previous: AnalysisCriterion[] = [],
) => planFilterCriteria(criteria, text, [previous], true, names) !== undefined;

const include = (excerpt: string, metric_name?: string) => ({
  source: { kind: "include" as const, excerpt, ...(metric_name ? { metric_name } : {}) },
});
describe("筛选条件的原文、目录和集合运算", () => {
  it.each([["一百万亿元", "100000000000000"], ["0.15万亿元", "150000000000"]])(
    "金额在同一量纲按十进制校验，不能错一位数量级 %s", (phrase, value) => {
      const text = "存款超过" + phrase;
      const threshold = {...deposit, unit:"元", value, ...include(text)};
      expect(check(text,[threshold])).toBe(true);
      expect(check(text,[{...threshold, value:value.slice(0,-1)}])).toBe(false);
    },
  );
  it.each([
    ["存款不能超过10亿元", "include", "lte", "lte"],
    ["存款不应超过10亿元", "include", "lte", "lte"],
    ["存款不能低于10亿元", "include", "gte", "gte"],
    ["存款不得低于10亿元", "include", "gte", "gte"],
    ["存款不应该大于等于10亿元", "include", "lt", "lt"],
    ["存款未能达到10亿元", "include", "lt", "lt"],
    ["存款不可以小于等于10亿元", "include", "gt", "gt"],
    ["存款应超过10亿元", "include", "gt", "gt"],
    ["存款不允许低于10亿元", "include", "gte", "gte"],
    ["剔除存款低于10亿的机构，列出其余机构", "exclude", "lt", "gte"],
    ["排除存款超过10亿元的机构", "exclude", "gt", "lte"],
    ["存款在10亿以上，不含10亿", "include", "gt", "gt"],
    ["存款在10亿元以下（不含10亿元）", "include", "lt", "lt"],
    ["存款在10亿元以下", "include", "lte", "lte"],
    ["存款在10亿元以上（不含）", "include", "gt", "gt"],
    ["存款在10亿元以上（不含本数）", "include", "gt", "gt"],
    ["存款在10亿元以下（不含本数）", "include", "lt", "lt"],
    ["存款在10亿以上，不包含10亿", "include", "gt", "gt"],
    ["存款在10亿元以上，不含等于10亿元的情况", "include", "gt", "gt"],
    ["存款在10亿元以上（含本数）", "include", "gte", "gte"],
    ["剔除所有存款低于10亿的机构，列出其余机构", "exclude", "lt", "gte"],
    ["排除掉存款低于10亿的机构，列出剩下的", "exclude", "lt", "gte"],
    ["不要存款低于10亿元的机构", "exclude", "lt", "gte"],
    ["存款不能不超过10亿元", "include", "gt", "gt"],
    ["存款不可以不高于10亿元", "include", "gt", "gt"],
    ["不看贷款，只要存款高于10亿元的机构", "include", "gt", "gt"],
    ["不看贷款只看存款超过10亿元", "include", "gt", "gt"],
    ["不看贷款只看存款不低于10亿元", "include", "gte", "gte"],
    ["存款超过10亿元（含利息）", "include", "gt", "gt"],
    ["存款在10亿元以上（不含其他）", "include", "gte", "gte"],
    ["存款高于10亿元（含10）", "include", "gte", "gte"],
    ["存款没有超过10亿元", "include", "lte", "lte"],
    ["存款不到10亿元", "include", "lt", "lt"],
  ] as const)(
    "自然语言不再重复取反，未签明条件的请求须修正：%s",
    (excerpt, kind, operator, expected) => {
      const c = { ...deposit, operator, value: "10" };
      expect(check(excerpt, [c])).toBe(false);
      const input = { ...c, source: { kind, excerpt } };
      expect(planFilterCriteria([input], excerpt, [], false, names)).toEqual([
        [{ ...c, operator: expected }],
      ]);
      expect(check(excerpt, [{ ...c, ...include("10亿元") }])).toBe(false);
    },
  );
  it.each([
    ["扣除准备金后存款超过5亿元", "gt"],
    ["不考虑地区差异筛出存款超过5亿元", "gt"],
    ["先剔除没有数据的机构再看存款超过5亿元", "gt"],
    ["存款扣除利息后超过5亿元", "gt"],
    ["存款不考虑地区差异时超过5亿元", "gt"],
    ["存款扣除调整项后不能超过5亿元", "lte"],
    ["筛出存款跨过5亿元门槛的机构", "gt"],
    ["不良率相近的银行里存款超过5亿元", "gt"],
  ] as const)("比较式以外的说明不改变结构化条件：%s", (text, operator) => {
    const c = { ...deposit, operator };
    expect(planFilterCriteria([{ ...c, ...include(text) }], text, [], false, names)).toEqual([[c]]);
    expect(check(text, [{ ...c, value: "7", ...include(text) }])).toBe(false);
  });
  it.each([
    [">", "gt"],
    [">=", "gte"],
    ["≥", "gte"],
    ["<", "lt"],
    ["<=", "lte"],
    ["≤", "lte"],
    ["＜", "lt"],
  ] as const)(
    "原文数学符号 %s 必须与原条件严格一致，排除集合时先校验再取补",
    (symbol, expected) => {
      for (const kind of ["include", "exclude"] as const) {
        const excerpt = "存款" + symbol + " 5亿元";
        for (const operator of ["lt", "gt", "gte", "lte"] as const) {
          const c = { ...deposit, operator, source: { kind, excerpt } };
          expect(check(excerpt, [c])).toBe(expected === operator);
        }
      }
    },
  );
  it("没有筛选范围时不能凭原文中的数字选择方向", () => {
    for (const q of ["不剔除存款低于10亿元的机构", "不限定存款低于10亿"]) {
      for (const operator of ["gt", "gte", "lt", "lte"] as const)
        expect(check(q, [{ ...deposit, operator, value: "10" }])).toBe(false);
    }
  });
  it("阈值和用途分开签明，余下数字不得遗漏或冒充条件", () => {
    const text = "存款超过5亿且不良率的上限为2%，只列前3家";
    const left = { ...deposit, ...include("存款超过5亿") };
    const right = { ...rate, operator: "lte" as const, ...include("不良率的上限为2%") };
    const plan = (criteria: Parameters<typeof planFilterCriteria>[0], extra: string[]) => {
      return planFilterCriteria(
        criteria,
        text,
        [],
        false,
        names,
        undefined,
        undefined,
        undefined,
        extra,
      );
    };
    expect(plan([left, right], ["只列前3家"])).toBeDefined();
    expect(plan([left], ["只列前3家"])).toBeUndefined();
    for (const extra of [[], ["3家"], ["列出3家"], ["只列前3家", "存款超过5亿"]])
      expect(plan([left, right], extra)).toBeUndefined();
  });
  it("同量纲多指标逐项绑定明确的目录名称及独立摘录，不用名称子串推断主语", () => {
    for (const [d, l] of [
      ["存款超过5亿", "贷款超过3亿"],
      ["超过5亿元的存款", "超过3亿元的贷款"],
    ] as const) {
      const text = d + "和" + l + "分别列出";
      const first = { ...deposit, ...include(d, "存款") };
      const second = { ...loan, ...include(l, "贷款") };
      expect(check(text, [second, first])).toBe(true);
      expect(planFilterCriteria([first, second], text, [], false, names, [[2], [1]])).toEqual([
        [loan],
        [deposit],
      ]);
      for (const wrong of [
        [first],
        [second],
        [
          { ...first, value: "3" },
          { ...second, value: "5" },
        ],
        [{ ...first, ...include(d) }, second],
        [{ ...first, ...include(l, "存款") }, second],
        [
          { ...first, value: "3", ...include(text, "存款") },
          { ...second, value: "5", ...include(text, "贷款") },
        ],
        [{ ...first, ...include(text, "存款") }, second],
      ])
        expect(check(text, wrong)).toBe(false);
      expect(
        planFilterCriteria(
          [first, second],
          text,
          [],
          false,
          new Map([
            ["D", ["甲"]],
            ["L", ["乙"]],
          ]),
        ),
      ).toBeUndefined();
    }
  });
  it.each([
    ["存款≥1亿元", "贷款≤3亿元", "≥1亿元，贷款", "≤3亿元，存款"],
    ["1亿元≤存款", "3亿元≥贷款", "贷款，1亿元≤", "存款，3亿元≥"],
    ["存款>=1亿元", "贷款<=3亿元", ">=1亿元，贷款", "<=3亿元，存款"],
  ])(
    "显式数学式只接受对应操作数，不能跨分句交换或把两组独立门槛重复套用 %s",
    (d, l, left, right) => {
      const original = d + "，" + l;
      const text = "贷款，" + original + "，存款与贷款都列出";
      const lower = { ...deposit, operator: "gte" as const, value: "1" };
      const upper = { ...loan, operator: "lte" as const };
      const correct = [
        { ...lower, ...include(d, "存款") },
        { ...upper, ...include(l, "贷款") },
      ];
      const swapped = [
        { ...upper, metric_ref: "D", ...include(right, "存款") },
        { ...lower, metric_ref: "L", ...include(left, "贷款") },
      ];
      const duplicated = ["D", "L"].flatMap((metric_ref) =>
        [lower, upper].map((c) => ({
          ...c,
          metric_ref,
          ...include(original, metric_ref === "D" ? "存款" : "贷款"),
        })),
      );
      expect(planFilterCriteria(correct, text, [], false, names)).toEqual([[lower, upper]]);
      expect(
        check(original, [
          { ...lower, ...include(original, "存款") },
          { ...upper, ...include(original, "贷款") },
        ]),
      ).toBe(true);
      expect(
        check(original, [
          { ...lower, ...include(original) },
          { ...upper, metric_ref: "D", ...include(original) },
        ]),
      ).toBe(false);
      expect(check(text, swapped)).toBe(false);
      expect(check(text, [...swapped].reverse())).toBe(false);
      expect(check(original, duplicated)).toBe(false);
      expect(check(original, [...duplicated].reverse())).toBe(false);
    },
  );
  it("嵌套目录名称按原问中的完整位置消歧，前置说明和截短摘录均不改变归属", () => {
    const catalog = new Map([
      ["A", ["存款余额"]],
      ["P", ["个人存款余额"]],
      ["C", ["企业存款余额"]],
    ]);
    const personal = { ...deposit, metric_ref: "P", operator: "gte" as const, value: "1" };
    const company = { ...loan, metric_ref: "C", operator: "lte" as const };
    for (const prefix of ["", "筛选", "截至上月底，要求"]) {
      const text = prefix + "个人存款余额≥1亿元，企业存款余额≤3亿元";
      const second = { ...company, ...include("企业存款余额≤3亿元", "企业存款余额") };
      const plan = (metric_ref: string, excerpt: string, name: string) =>
        planFilterCriteria(
          [{ ...personal, metric_ref, ...include(excerpt, name) }, second],
          text,
          [],
          false,
          catalog,
        );
      expect(plan("P", "个人存款余额≥1亿元", "个人存款余额")).toEqual([[personal, company]]);
      expect(plan("A", "个人存款余额≥1亿元", "存款余额")).toBeUndefined();
      expect(plan("A", "存款余额≥1亿元", "存款余额")).toBeUndefined();
    }
    const shared = "个人存款余额与存款余额均≥1亿元";
    const both = [
      { ...personal, ...include(shared, "个人存款余额") },
      { ...personal, metric_ref: "A", ...include(shared, "存款余额") },
    ];
    expect(planFilterCriteria(both, shared, [], false, catalog)).toBeDefined();
  });
  it("同名正式指标不凭选项消除歧义，正式全名优先于比较项共享的基础名", () => {
    const catalog = new Map([...names, ["D-yoy", ["各项存款余额较同期增量", "各项存款余额"]]]);
    const name = "各项存款余额",
      excerpt = name + "超过5亿元";
    const first = { ...deposit, ...include(excerpt, name) };
    expect(planFilterCriteria([first], excerpt, [], false, catalog)).toEqual([[deposit]]);
    expect(
      planFilterCriteria([{ ...first, metric_ref: "D-yoy" }], excerpt, [], false, catalog),
    ).toBeUndefined();
    const ambiguous = new Map([...catalog, ["other", [name]]]);
    expect(planFilterCriteria([first], excerpt, [], false, ambiguous)).toBeUndefined();
    const change = "各项存款余额较同期增量";
    const q = change + "超过5亿元";
    expect(
      planFilterCriteria(
        [{ ...deposit, metric_ref: "D-yoy", ...include(q, change) }],
        q,
        [],
        false,
        catalog,
      ),
    ).toBeDefined();
    expect(planFilterCriteria([first], q, [], false, catalog)).toBeUndefined();
  });
  it("多个指标共享同一数量时条件一致，不能重复占位或编造连续摘录", () => {
    const q = "存款和贷款都超过5亿元";
    const left = { ...deposit, ...include(q, "存款") };
    const right = { ...loan, value: "5", ...include(q, "贷款") };
    expect(check(q, [left, right])).toBe(true);
    expect(check(q, [right, left])).toBe(true);
    for (const wrong of [
      left,
      { ...right, operator: "gte" as const },
      { ...right, metric_ref: "D" },
      { ...right, source: left.source },
      { ...right, ...include("贷款超过5亿元", "贷款") },
      { ...right, value: "5", unit: "万元" },
    ])
      expect(check(q, [left, wrong])).toBe(false);
    expect(check(q, [left, { ...left, value: "50000", unit: "万元" }])).toBe(false);
  });
  it("排除整体交集不是逐项取反，拒绝重复使用同一排除范围", () => {
    const q = "剔除存款和贷款都超过5亿元的机构";
    const a = { ...deposit, source: { kind: "exclude" as const, excerpt: q, metric_name: "存款" } };
    const b = { ...a, metric_ref: "L", source: { ...a.source, metric_name: "贷款" } };
    expect(check(q, [a, b])).toBe(false);
    expect(check(q, [a, { ...b, ...include("贷款都超过5亿元", "贷款") }])).toBe(false);
    const both = "剔除存款低于5亿元的机构，贷款超过3亿元";
    const exclusion = {
      ...a,
      operator: "lt" as const,
      source: { ...a.source, excerpt: "剔除存款低于5亿元的机构" },
    };
    const other = { ...loan, ...include("贷款超过3亿元", "贷款") };
    expect(planFilterCriteria([exclusion, other], both, [], false, names)).toEqual([
      [{ ...deposit, operator: "gte" }, loan],
    ]);
  });
  it("复合门槛不可漏掉单侧，重复数值按原文位置分别绑定", () => {
    const q = "存款不能低于5亿元且不应超过10亿元，贷款超过10亿元";
    const source = include("存款不能低于5亿元且不应超过10亿元", "存款");
    const lower = { ...deposit, operator: "gte" as const, ...source };
    const higher = { ...lower, value: "10", operator: "lte" as const };
    const other = { ...loan, value: "10", ...include("贷款超过10亿元", "贷款") };
    expect(check(q, [lower, higher, other])).toBe(true);
    expect(check(q, [lower, other])).toBe(false);
    expect(check(q, [lower, higher])).toBe(false);
    expect(check(q, [lower, { ...higher, metric_ref: "L" }, { ...other, metric_ref: "D" }])).toBe(
      false,
    );
    expect(check(q, [lower, { ...higher, ...include("超过10亿元", "存款") }, other])).toBe(false);
  });
  it("没有重复主语时只允许原文连续短语，不人工拼成整句", () => {
    const q = "分别统计不良率高于10%的机构和低于0%的机构，各有多少家？";
    const high = { ...rate, value: "10", operator: "gt" as const };
    const low = { ...rate, value: "0" };
    const plan = (excerpt: string) =>
      planFilterCriteria(
        [
          { ...high, ...include("不良率高于10%") },
          { ...low, ...include(excerpt) },
        ],
        q,
        [],
        false,
        names,
        [[1], [2]],
      );
    expect(plan("低于0%")).toEqual([[high], [low]]);
    for (const unsupported of ["不良率低于0%", "虚构口径低于0%", "高于0%", "低于5%"])
      expect(plan(unsupported)).toBeUndefined();
    const metrics = new Map([...names, ["F", ["关注率"]]]);
    const mixed = "先统计不良率高于10%的机构。再按关注率高于3%的机构和低于0%的机构分别计数。";
    const first = { ...high, ...include("不良率高于10%", "不良率") };
    const next = { ...high, value: "3", metric_ref: "F", ...include("关注率高于3%", "关注率") };
    for (const excerpt of ["不良率低于0%", "虚构口径低于0%", "低于0%"]) {
      const wrong = { ...low, ...include(excerpt, "不良率") };
      expect(
        planFilterCriteria([first, next, wrong], mixed, [], false, metrics, [[1], [2], [3]]),
      ).toBeUndefined();
    }
  });
  it("带数量级的户数按原量纲核对", () => {
    const refs = new Map([...names, ["C", ["客户数"]]]);
    const q = "存款超5亿且客户数至少3.2万户";
    const count: AnalysisCriterion = {
      metric_ref: "C",
      operator: "gte",
      value: "32000",
      unit: "户",
    };
    const first = { ...deposit, ...include("存款超5亿") };
    const next = { ...count, ...include("客户数至少3.2万户") };
    expect(planFilterCriteria([first, next], q, [], false, refs)).toEqual([[deposit, count]]);
    expect(
      planFilterCriteria([first, { ...next, value: "3.2" }], q, [], false, refs),
    ).toBeUndefined();
  });
  it("显式分组完整且每项恰好一次，共用单位的区间两侧属于同一指标、同一名单", () => {
    const q = "存款在10至20亿元之间，贷款超过3亿元";
    const source = include("存款在10至20亿元之间", "存款");
    const lower = { ...deposit, operator: "gte" as const, value: "10" };
    const higher = { ...deposit, operator: "lte" as const, value: "20" };
    const a = { ...lower, ...source };
    const b = { ...higher, ...source };
    const other = { ...loan, ...include("贷款超过3亿元", "贷款") };
    const criteria = [a, b, other];
    expect(planFilterCriteria(criteria, q, [], false, names, [[3], [1, 2]])).toEqual([
      [loan],
      [lower, higher],
    ]);
    for (const groups of [[[1, 2]], [[1, 2], [2]], [[1], [2, 3]], [[1, 2], [4]], [[], [1, 2, 3]]])
      expect(planFilterCriteria(criteria, q, [], false, names, groups)).toBeUndefined();
    expect(check(q, [a, other])).toBe(false);
    expect(check(q, [{ ...a, operator: "lt" }, { ...b, operator: "gt" }, other])).toBe(false);
    expect(check(q, [{ ...a, source: { ...a.source, kind: "exclude" } }, b, other])).toBe(false);
  });
});
describe("已核实条件在新一轮的适用范围", () => {
  it("前轮机构与期间已核对后，保留原指标的完整条件", () => {
    expect(check("日期不变", [deposit, rate], [deposit, rate])).toBe(true);
    expect(check("日期不变", [deposit], [deposit, rate])).toBe(false);
    expect(check("日期不变", [{ ...deposit, operator: "lt" }, rate], [deposit, rate])).toBe(false);
  });
  it("沿用摘录只认已执行父条件及其原文，不用历史门槛覆盖本次修改", () => {
    const parent = "存款超过5亿元且贷款超过5亿元，不良率低于2%";
    const executed = [[{ ...deposit, value: "500000000", unit: "元" }, rate]];
    const quote = (excerpt: string) => ({
      ...deposit,
      source: { kind: "inherit" as const, excerpt, metric_name: "存款" },
    });
    const inherited = quote("存款超过5亿元");
    const text = "把不良率上限调至百分之三，剩余不动";
    const next = {
      ...rate,
      value: "3",
      source: { kind: "include" as const, excerpt: "不良率上限调至百分之三" },
    };
    const plan = (item: typeof inherited, source?: string) =>
      planFilterCriteria([item, next], text, executed, false, names, undefined, undefined, source);
    expect(plan(inherited, parent)).toEqual([[deposit, { ...rate, value: "3" }]]);
    expect(plan(inherited)).toBeUndefined();
    for (const item of [
      quote("贷款超过5亿元"),
      quote("存款高于5亿元"),
      quote("不良率低于2%"),
      { ...inherited, operator: "gte" as const },
      { ...inherited, value: "5.01" },
      { ...inherited, unit: "万元" },
    ])
      expect(plan(item, parent)).toBeUndefined();
    expect(
      planFilterCriteria(
        [inherited, rate],
        "存款门槛改为7亿元",
        executed,
        false,
        names,
        undefined,
        undefined,
        parent,
      ),
    ).toBeUndefined();
  });
  it("只改上限时，同一指标已核实的下限仍有效", () => {
    const upper: AnalysisCriterion = { ...deposit, value: "30", operator: "lt" };
    const prior = [deposit, upper];
    const next = { ...upper, value: "25", ...include("上限改成25亿元") };
    expect(check("把存款的上限改成25亿元", [deposit, next], prior)).toBe(true);
    expect(check("把存款的上限改成25亿元", [deposit, { ...next, operator: "gt" }], prior)).toBe(
      false,
    );
    expect(check("把存款的上限改成25亿元", [deposit, upper], prior)).toBe(false);
  });

  it("续问沿用已经执行的独立分组，明确交集时可以合并", () => {
    const prior = [[deposit], [rate]];
    expect(planFilterCriteria([deposit, rate], "按原条件再查", prior, true, names)).toEqual(prior);
    const criteria = [
      { ...deposit, ...include("存款超5亿元") },
      { ...rate, ...include("不良率低于2%") },
    ];
    expect(
      planFilterCriteria(criteria, "改查存款超5亿元且不良率低于2%的", prior, true, names, [[1, 2]]),
    ).toEqual([[deposit, rate]]);
  });
  it("新日期重申相同数量时，不能交换指标出处", () => {
    const q = "改看六月末，存款超过5亿元，贷款低于5亿元";
    const first = { ...deposit, ...include("存款超过5亿元", "存款") };
    const second = {
      ...loan,
      operator: "lt" as const,
      value: "5",
      ...include("贷款低于5亿元", "贷款"),
    };
    const prior = [[deposit, { ...loan, operator: "lt" as const, value: "5" }]];
    expect(planFilterCriteria([first, second], q, prior, true, names)).toEqual(prior);
    expect(
      planFilterCriteria([{ ...first, source: second.source }, second], q, prior, true, names),
    ).toBeUndefined();
    expect(
      planFilterCriteria([{ ...first, ...include("低于5亿元") }, second], q, prior, true, names),
    ).toBeUndefined();
  });
});
describe("原始条件只在排除单个集合时取补", () => {
  it.each([
    ["存款不低于1亿元（含）", "include", "gte", ["等于", "高于"]],
    ["存款不超过1亿元（含）", "include", "lte", ["低于", "等于"]],
    ["排除所有存款低于1亿元的机构", "exclude", "lt", ["等于", "高于"]],
    ["排除全部存款低于1亿元的机构", "exclude", "lt", ["等于", "高于"]],
    ["排除存款不低于1亿元（含）的机构", "exclude", "gte", ["低于"]],
    ["删除存款达到1亿元的记录后还剩哪些", "exclude", "gte", ["低于"]],
    ["存款刚好1亿元也算，超过就不选", "include", "lte", ["低于", "等于"]],
    ["存款不能不超过1亿元", "include", "gt", ["高于"]],
    ["存款在1亿元以上（不含本数）", "include", "gt", ["高于"]],
  ] as const)("%s", (excerpt, kind, operator, expected) => {
    const original = { ...deposit, value: "1", operator, source: { kind, excerpt } };
    const plan = planFilterCriteria([original], excerpt, [], false, names);
    const boundary = plan?.[0]?.[0];
    expect(boundary).toBeDefined();
    if (!boundary) return;
    const matches = {
      gt: (n: number) => n > 1,
      gte: (n: number) => n >= 1,
      lt: (n: number) => n < 1,
      lte: (n: number) => n <= 1,
    };
    expect(["低于", "等于", "高于"].filter((_, i) => matches[boundary.operator](i))).toEqual(
      expected,
    );
    expect(boundary).not.toHaveProperty("source");
  });
});
