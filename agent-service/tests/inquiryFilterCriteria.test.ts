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
  it("同一正式差额分组统计，补全省略的主语和引用整句得到相同执行条件", () => {
    const question = "7月末全省各行有多少家净利润同比增长、多少家下降？";
    const up = { metric_ref: "P", operator: "gt" as const, value: "0", unit: "元" };
    const down = { ...up, operator: "lt" as const };
    const plan = (positive: string, negative: string) => planFilterCriteria([
      { ...up, source: { kind: "positive_change", excerpt: positive } },
      { ...down, source: { kind: "negative_change", excerpt: negative } },
    ], question, [], false, new Map([["P", ["净利润较同期", "净利润"]]]), [[1], [2]], new Set(["P"]));
    const grouped = [up, down].map(item => [{ ...item, unit: "原值", basis: "sign" }]);
    expect(plan("净利润同比增长", "净利润同比下降")).toEqual(grouped);
    expect(plan("增长", "多少家下降")).toEqual(grouped);
    expect(plan(question, question)).toEqual(grouped);
  });

  it("增减方向不能替代正式数值门槛，来源方向与操作符必须一致", () => {
    const criterion = { ...deposit, value: "0", source: { kind: "positive_change" as const, excerpt: "存款增加" } };
    const plan = (question: string, item = criterion) =>
      planFilterCriteria([item], question, [], false, names, undefined, new Set(["D"]));
    expect(plan("存款增加超过5亿元")).toBeUndefined();
    expect(plan("同比增加超过5亿元")).toBeUndefined();
    expect(plan("存款增加", { ...criterion, operator: "lt" })).toBeUndefined();
    expect(plan("存款增加", { ...criterion, operator: "gte" })).toBeUndefined();
  });

  it("追问原有筛选时只能把已执行门槛当作背景，新增金额不能被方向取代", () => {
    const growth = { ...deposit, value: "0", unit: "原值", basis: "sign" as const };
    const plan = (question: string, previous: AnalysisCriterion) => planFilterCriteria(
      [{ ...growth, source: { kind: "positive_change" } }], question, [[previous]], false, names, undefined, new Set(["D"]),
    );
    expect(plan("改看同比增加超过5亿元的机构", growth)).toBeUndefined();
    expect(plan("改看存款增加超过6亿元的机构", deposit)).toBeUndefined();
    expect(plan("原来存款超过5亿元，改看同比增加", deposit)).toEqual([[growth]]);
  });

  it("沿用依据不匹配和分组冲突分别反馈出错字段，方向筛选仍须按正式差额执行", () => {
    const message: string[] = [];
    const sign = {...deposit, value: "0", source: {kind: "positive_change" as const, excerpt: "存款增长"}};
    const plan = (question: string, groups?: number[][], item = sign) => planFilterCriteria(
      [item], question, [], false, names, groups, new Set(["D"]), undefined, reason => message.push(reason),
    );
    const inherited = { ...deposit, source: { kind: "inherit" as const, excerpt: "沿用原条件" } };
    expect(planFilterCriteria([inherited], "重新筛选", [[deposit]], true, names, undefined, undefined, undefined,
      reason => message.push(reason))).toBeUndefined();
    expect(plan("存款增长的行", [[1], [1]])).toBeUndefined();
    expect(message[0]).toContain("source.excerpt");
    expect(message[1]).toContain("filter_groups");
    const expected = [[{metric_ref:"D", operator:"gt", value:"0", unit:"原值", basis:"sign"}]];
    expect(plan("存款增长的行")).toEqual(expected);
    expect(plan("存款增加的行")).toEqual(expected);
    expect(plan("存款增加的行", undefined, { ...sign, operator: "lt" })).toBeUndefined();
  });
  it("明确门槛与沿用条件仍要求本轮摘录，不能借方向的简写绕过来源核验", () => {
    for (const kind of ["quantity", "inherit"] as const) {
      const item = { ...deposit, source: { kind } };
      expect(planFilterCriteria([item], "存款超过5亿元", [[deposit]], true, names)).toBeUndefined();
    }
    const inherited = { ...deposit, source: { kind: "inherit" as const, excerpt: "沿用" } };
    expect(planFilterCriteria([inherited], "沿用", [], false, names)).toBeUndefined();
    expect(planFilterCriteria([inherited], "沿用", [[deposit]], true, names)).toEqual([[deposit]]);
  });
  it.each(["不能低于", "不应低于", "不是低于", "不低于"])("自然语言方向由模型提交：%s", wording => {
    const question = `存款${wording}5亿元的机构`;
    const criterion = { ...deposit, operator: "gte" as const };
    const source = { kind: "quantity" as const, excerpt: question };
    expect(planFilterCriteria([{ ...criterion, source }], question, [], false, names)).toEqual([[criterion]]);
    expect(check(question, [{ ...criterion, value: "6" }])).toBe(false);
  });
  it("明确改为相反方向时，模型可用本轮原文更新已执行的条件", () => {
    const question = "改为存款不应高于5亿元";
    const changed = { ...deposit, operator: "lte" as const };
    const source = { kind: "quantity" as const, excerpt: question };
    expect(planFilterCriteria([{ ...changed, source }], question, [[deposit]], true, names)).toEqual([[changed]]);
  });
  it("已摘录本轮新条件时，不将原门槛再强制加入筛选", () => {
    const question = "把存款门槛从5亿元改到6亿元";
    const changed = { ...deposit, value: "6" };
    const source = { kind: "quantity" as const, excerpt: "6亿元" };
    expect(planFilterCriteria([{ ...changed, source }], question, [[deposit]], true, names)).toEqual([[changed]]);
  });
  it("明确写出的数学符号和边界不能因为同一个数出现在原文就通过", () => {
    const question = "哪些机构存款>5亿且不良率≤2%？";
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
    expect(check(question + "两端都不含。", [
      { ...lo, operator: "gt" }, { ...hi, operator: "lt" },
    ])).toBe(true);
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
    expect(check("改成存款<25亿元", [deposit, { ...next, operator: "gt" }], prior)).toBe(
      false,
    );
    expect(check("把存款的上限改成25亿元", [deposit, upper], prior)).toBe(false);
  });
  it("中文开闭边界由模型选择，显式符号仍按原文核对", () => {
    expect(check("不良率没有超过2%的机构", [{ ...rate, operator: "lte" }])).toBe(true);
    expect(check("不良率<=2%的机构", [{ ...rate, operator: "gt" }])).toBe(false);
    expect(check("不良率不到2%的机构", [rate])).toBe(true);
    expect(check("不良率<2%的机构", [{ ...rate, operator: "gt" }])).toBe(false);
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
  it("同一正式指标可直接引用省略名称的原文，无需推测或拼接业务称呼", () => {
    const metrics = new Map([["R", ["个人活期存款余额较同期增幅", "个人活期存款余额"]]]);
    const text = "分别统计个人活期存款余额同比增幅高于10%的机构和低于0%的机构";
    const source = (excerpt: string) => ({kind: "quantity" as const, excerpt});
    const high = {...rate, metric_ref: "R", operator: "gt" as const, value: "10"};
    const low = {...rate, metric_ref: "R", value: "0"};
    const plan = (label: string) => planFilterCriteria([
      {...high, source: source("同比增幅高于10%")}, {...low, source: source(label + "低于0%")},
    ], text, [], false, metrics, [[1], [2]]);
    expect(plan("")).toEqual([[high], [low]]);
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
  it("未写家数单位时，排名字段不跨过榜单数量误绑后面的金额", () => {
    const labels = new Map([["D", ["各项存款余额", "存款余额"]], ["L", ["各项贷款余额"]]]);
    const ranking = {metricRef: "D", topN: 10, baseName: "各项存款余额", unit: "元"};
    const item = {...loan, source: {kind: "quantity" as const, excerpt: "贷款余额高于3亿元"}};
    const plan = (question: string) => planFilterCriteria([item], question, [], false, labels, undefined, undefined, ranking);
    expect(plan("存款余额排名前10的机构中，贷款余额高于3亿元")).toEqual([[loan]]);
    expect(plan("贷款余额高于3亿元，并且在存款余额前10家中，按存款余额排序")).toEqual([[loan]]);
    const full = "存款余额排名前10的机构中，贷款余额高于3亿元";
    expect(planFilterCriteria([{...item, source: {...item.source, excerpt: full}}], full,
      [], false, labels, undefined, undefined, ranking)).toEqual([[loan]]);
    expect(plan("存款余额排名前10的机构中，存款余额超过5亿元且贷款余额高于3亿元")).toBeUndefined();
  });
  it.each(["10", "10家"])("榜单名额%s与月份相同也不能遗漏当月的另一项门槛", size => {
    const labels = new Map([...names, ["L", ["贷款余额", "贷款"]]]);
    const ranking = {metricRef: "D", topN: 10, baseName: "各项存款余额", unit: "元"};
    const onlyRate = {...rate, source: {kind: "quantity" as const, excerpt: "不良率低于2%"}};
    for (const month of [10, 11]) {
      const q = `存款排名前${size}的机构，贷款余额${month}月末高于3亿元且不良率低于2%`;
      expect(planFilterCriteria([onlyRate], q, [], false, labels, undefined, undefined, ranking)).toBeUndefined();
      const all = planFilterCriteria([loan, onlyRate], q, [], false, labels, undefined, undefined, ranking);
      expect(all).toEqual([[loan, rate]]);
    }
    const reverse = "存款余额十一月末高于5亿元且不良率低于2%，取存款余额前" + size;
    expect(planFilterCriteria([onlyRate], reverse, [], false, labels, undefined, undefined, ranking)).toBeUndefined();
    expect(planFilterCriteria([deposit, onlyRate], reverse, [], false, labels, undefined, undefined, ranking))
      .toEqual([[deposit, rate]]);
  });
  it("已确认的榜单名额仅覆盖对应机构数，不抵扣同值的其他计数、比较或区间", () => {
    const labels = new Map([...names, ["C", ["网点数"]], ["R", ["存款名次"]]]);
    const ranking = {metricRef: "R", topN: 10, baseName: "各项存款余额", unit: "名"};
    const plan = (subject: string, scope = ranking) => planFilterCriteria([
      {...loan, source: {kind: "quantity", excerpt: "贷款超过3亿元"}},
    ], subject + "，贷款超过3亿元", [], false, labels, undefined, undefined, scope);
    expect(plan("存款前十家")).toEqual([[loan]]);
    expect(plan("存款前十家，网点数超过10家")).toBeUndefined();
    expect(plan("网点数超过10家", {...ranking, metricRef: "C", baseName: "网点数", unit: "家"})).toBeUndefined();
    expect(plan("存款>=10家")).toBeUndefined();
    expect(plan("存款5至10家")).toBeUndefined();
  });
  it("已确认的机构数不移位后续金额门槛，不抵扣同值的真实计数、符号或区间", () => {
    const labels = new Map([...names, ["C", ["网点数"]], ["H", ["客户数"]]]);
    const scope = {organizationCount: 3, units: new Map([["D", "元"], ["L", "元"], ["C", "家"], ["H", "户"]])};
    const plan = (text: string) => planFilterCriteria([deposit, loan], text, [], false, labels,
      undefined, undefined, scope);
    const question = "这3家中，存款超5亿元且贷款超3亿元";
    expect(plan(question)).toEqual([[deposit, loan]]);
    expect(plan(question + "且网点数超过3家")).toBeUndefined();
    expect(plan(question + "且客户数超过3户")).toBeUndefined();
    expect(plan("3到5家网点数，存款超5亿元且贷款超3亿元")).toBeUndefined();
    expect(plan(">=3家，存款超5亿元且贷款超3亿元")).toBeUndefined();
    const growth = {...loan, value: "0", unit: "元",
      source: {kind: "positive_change" as const, excerpt: "贷款增加"}};
    const mixed = (prefix: string) => planFilterCriteria([deposit, growth],
      prefix + "存款超5亿元且贷款增加", [], false, labels, undefined, new Set(["L"]), scope);
    expect(mixed("这三家里")).toEqual([[deposit, {...loan, value: "0", unit: "原值", basis: "sign"}]]);
    expect(mixed("四家里")).toBeUndefined();
    expect(mixed("=3家，")).toBeUndefined();
    expect(mixed("1至3家，")).toBeUndefined();
    const count: AnalysisCriterion = {metric_ref: "C", operator: "gte", value: "3", unit: "家"};
    const threshold = {...count, value: "4"};
    const scoped = "这3家中，网点数至少4家";
    expect(planFilterCriteria([threshold], scoped, [], false, labels, undefined, undefined, scope))
      .toEqual([[threshold]]);
    expect(planFilterCriteria([threshold, deposit], scoped + "且存款余额超过5亿元", [], false, labels,
      undefined, undefined, scope)).toEqual([[threshold, deposit]]);
    for (const excerpt of ["贷款增加", "各项贷款余额增加"]) {
      const countQuestion = "至少3家网点数且" + excerpt;
      const change = {...growth, source: {...growth.source, excerpt}};
      expect(planFilterCriteria([change], countQuestion, [], false, labels, undefined, new Set(["L"]), scope))
        .toBeUndefined();
      expect(planFilterCriteria([count, change], countQuestion, [], false, labels, undefined, new Set(["L"]), scope))
        .toEqual([[count, {...loan, value: "0", unit: "原值", basis: "sign"}]]);
      const ambiguous = new Map(labels).set("C2", ["网点数"]);
      expect(planFilterCriteria([change], countQuestion, [], false, ambiguous, undefined, new Set(["L"]),
        {...scope, units: new Map(scope.units).set("C2", "家")})).toBeUndefined();
    }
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

  it("从同一指标的两组方向切换到新交集时，提示更新目标，不能静默丢掉原条件", () => {
    const up = {...deposit, value: "0", unit: "原值", basis: "sign" as const};
    const down = {...up, operator: "lt" as const};
    const question = "同期贷款减少但存款增加的有几家";
    const criteria = [
      {...down, metric_ref: "L", source: {kind: "negative_change" as const, excerpt: "贷款减少"}},
      {...up, source: {kind: "positive_change" as const, excerpt: "存款增加"}},
    ];
    const messages: string[] = [];
    const plan = (preserve: boolean) => planFilterCriteria(
      criteria, question, [[up], [down]], preserve, names, undefined, new Set(["D", "L"]), undefined,
      reason => messages.push(reason),
    );
    expect(plan(true)).toBeUndefined();
    expect(messages[0]).toContain("target_change");
    expect(plan(false)).toEqual([[{...down, metric_ref: "L"}, up]]);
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
