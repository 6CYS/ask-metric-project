import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { QueryDate } from "../src/inquiry/sourceConditions.js";
import type { DateModelValue } from "../src/business-context/types.js";
import { BackendApiError, type BackendClient } from "../src/backendClient.js";
import { historySources } from "../src/historySources.js";
import { inquiryTargetReference } from "../src/inquiry/targetContext.js";
import { catalogBindingState } from "../src/analysis/bindings.js";
import { MemoryCommandBridge, testRequestContext } from "../src/tools/testUtils.js";
import {
  inquiryTargetCoverage,
  resolveInquiryTarget,
  readInquiryTargetSnapshot,
  type InquiryTargetSnapshot,
} from "../src/inquiry/target.js";

const baseline: InquiryTargetSnapshot = {
  version: 1,
  ref: "target:previous",
  operationId: "previous",
  sourceQuestion: "机构甲的存款余额",
  topic: "存款余额",
  organizations: { codes: ["A"], names: ["机构甲"] },
  time: { date_selection: "exact", start: "2026-08-27", end: "2026-08-27" },
};
function fixture(prior = baseline) {
  const resolveOrganizations = vi.fn((scope: string, names?: string[]) =>
    Promise.resolve({
      codes: names ?? ["A", "B"],
      names: names ?? ["机构甲", "机构乙"],
      ...(scope === "all_banks"
        ? {
            scope: {
              kind: "authorized_cohort" as const,
              cohort: "rural_commercial_banks" as const,
            },
          }
        : {}),
    }),
  );
  const resolveTime = vi.fn<(value: string, calendar?: DateModelValue) => Promise<QueryDate>>((value: string) =>
    Promise.resolve({
      date_selection: "exact",
      start: value,
      end: value,
    }),
  );
  const context = {
    baseline: prior,
    operationId: "current",
    sourceQuestion: "追问",
    resolveOrganizations,
    resolveTime,
  };
  return { context, resolveOrganizations, resolveTime };
}

describe("追问引用上轮已核实的机构分组", () => {
  const change = {
    mode: "update", base_ref: baseline.ref,
    organizations: {mode: "replace", scope: "named", group_ref: "g1"},
  } as const;

  it("按编码重新授权原组，继续查询沿用同一名单", async () => {
    const {context, resolveOrganizations} = fixture();
    const next = await resolveInquiryTarget(change, {
      ...context, previousGroups: new Map([["g1", ["B", "C"]]]),
    });
    expect(resolveOrganizations).toHaveBeenCalledWith("named", ["B", "C"]);
    expect(next.organizations.codes).toEqual(["B", "C"]);
    const follow = await resolveInquiryTarget({mode: "continue", base_ref: next.ref},
      {...context, baseline: next, operationId: "next"});
    expect(follow.organizations.codes).toEqual(["B", "C"]);
  });

  it("失效、空组或同时手写名单时不查询；权限缩小不能只查一部分", async () => {
    const {context, resolveOrganizations} = fixture();
    const previousGroups = new Map([["g1", ["B", "C"]]]);
    for (const groups of [new Map<string, string[]>(), new Map([["g1", []]])])
      await expect(resolveInquiryTarget(change, {...context, previousGroups: groups})).rejects.toThrow();
    await expect(resolveInquiryTarget({...change, organizations: {...change.organizations, names: ["A"]}},
      {...context, previousGroups})).rejects.toThrow();
    expect(resolveOrganizations).not.toHaveBeenCalled();
    resolveOrganizations.mockResolvedValueOnce({codes: ["B"], names: ["乙行"]});
    await expect(resolveInquiryTarget(change, {...context, previousGroups})).rejects.toMatchObject({
      code: "INQUIRY_TARGET_SCOPE_CHANGED",
    });
  });
});

describe("旧会话的趋势窗口", () => {
  it.each([[6, 6], ["year_to_date", "latest_year"]] as const)("回读 %s 后按最新有数期继续趋势", (old, current) => {
    const time = { date_selection: "latest_snapshot", anchor_date: "2026-01-02" };
    const prior = { ...baseline, time, trend_window: old };
    const snapshot = readInquiryTargetSnapshot(prior);
    expect(snapshot?.time.trend_months).toBe(current);
    expect(snapshot).not.toHaveProperty("trend_window");
    expect(prior.time).not.toHaveProperty("trend_months");
    expect(readInquiryTargetSnapshot({ ...prior, time: baseline.time })).toBeUndefined();
    expect(readInquiryTargetSnapshot({ ...prior, time: { ...time, trend_months: "current_year" } })).toBeUndefined();
  });
});

describe("普通问数目标变更", () => {
  it("动态快照支持超出单批上限且同名不同码的机构，局部取数不省略其余目标的历史鉴权",()=>{
    const codes=Array.from({length:101},(_,index)=>"B"+index);
    const organizations={codes,names:codes.map(()=>"同名机构"),
      scope:{kind:"authorized_cohort",cohort:"rural_commercial_banks"},scope_fingerprint:"token"};
    const target={...baseline,organizations};
    expect(readInquiryTargetSnapshot(target)?.organizations.codes).toEqual(codes);
    const sources=historySources([{kind:"analysis_evidence",status:"succeeded",org_codes:[codes[0]],tasks:[],
      inquiry_target_snapshot:target}],()=>{throw new Error("bad scope")});
    expect(new Set(sources.organizationScopes.flat())).toEqual(new Set(codes));
  });
  it("补全唯一未决项后保留原机构、主题和期间，下一次剔除不恢复旧项", async () => {
    const prior = {...baseline, organizations: {...baseline.organizations, unresolved_names:["未定称呼"],require_complete:true}};
    const {context,resolveTime} = fixture(prior);
    const next = await resolveInquiryTarget({mode:"update",base_ref:prior.ref,
      organizations:{mode:"resolve_pending",scope:"named",names:["B"]}}, context);
    expect(next).toMatchObject({topic:prior.topic,time:prior.time,organizations:{codes:["A","B"],require_complete:true}});
    expect(next.organizations.unresolved_names).toBeUndefined();
    expect(resolveTime).not.toHaveBeenCalled();
    const updated = await resolveInquiryTarget({mode:"update",base_ref:next.ref,
      organizations:{mode:"remove",scope:"named",names:["A"]}}, {...context,baseline:next,operationId:"third"});
    expect(updated.organizations.codes).toEqual(["B"]);
    expect(updated.organizations.unresolved_names).toBeUndefined();
  });
  it.each(["remove","resolve_pending"] as const)("多个未知项不可任意替换，非成员不可剔除 %s",async mode=>{
    const {context}=fixture({...baseline,organizations:{...baseline.organizations,unresolved_names:["甲","乙"]}});
    await expect(resolveInquiryTarget({mode:"update",base_ref:baseline.ref,
      organizations:{mode,scope:"named",names:["C"]}},context)).rejects.toMatchObject({
        code:mode==="remove"?"INQUIRY_TARGET_SCOPE_CHANGED":"ANALYSIS_SCOPE_UNRESOLVED",
      });
  });
  it("沿用固化的动态目标时不能静默替换或漏掉旧成员",async()=>{
    const {context}=fixture({...baseline,organizations:{codes:["A","C"],names:["甲","丙"],
      scope:{kind:"authorized_cohort",cohort:"rural_commercial_banks"},scope_fingerprint:"original"}});
    await expect(resolveInquiryTarget({mode:"continue",base_ref:baseline.ref},context))
      .rejects.toMatchObject({code:"INQUIRY_TARGET_SCOPE_CHANGED"});
  });
  it("改口后只给待核实的原词，保留独立的精确命中，不绑定待确认候选", async () => {
    const question = "换成交易金额和费用，看成本变化。";
    const unresolved = {text: "交易金额", resolution: {status: "needs_confirmation",
      candidates: [{code: "MAYBE", value: "交易金额增幅"}]}};
    const matchMetricQuestion = vi.fn((q: string) => Promise.resolve({
      mentions: q === question ? [
        unresolved, unresolved,
        {text: "费用", resolution: {status: "ambiguous"}},
        {text: "成本", resolution: {status: "resolved", value: {codes: ["C"]}, metadata: {match: "exact"}}},
      ] : [{text: "存款余额", resolution: {status: "needs_confirmation"}}],
    }));
    const analysisBindMetrics = vi.fn(() => Promise.resolve({items: [
      {code: "C", name: "成本", binding_ref: "signed-C"},
    ]}));
    const request = testRequestContext({
      resolveBusinessField: (_field: string, codes: string[]) => Promise.resolve({status: "resolved", value: {codes}}),
      matchMetricQuestion, analysisBindMetrics,
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      originalMessage: question, inquiryTargetContext: {version: 1, baseline},
    });
    const context = await inquiryTargetReference(request, []);
    expect(JSON.parse(context.split("\n").pop() ?? "") as unknown).toMatchObject({
      current_target: null, previous_target: {ref: baseline.ref},
      metric_terms_to_verify: ["交易金额", "费用"], current_question_metrics: [{code: "C"}],
    });
    expect(context).not.toContain("MAYBE");
    expect(analysisBindMetrics).toHaveBeenCalledExactlyOnceWith(["C"], {signal: undefined, includeComparisons: true, includeGrowthRates: true});
    expect(await inquiryTargetReference(request, [])).toBe(context);
    expect(matchMetricQuestion).toHaveBeenCalledTimes(2);
  });

  it("命中原问里的短名称时保留正式定义供核对限定条件，不擅自改选口径", async () => {
    const description = "统计期末在册笔数，来源为业务明细表。";
    const request = testRequestContext({
      matchMetricQuestion: () => Promise.resolve({mentions: [
        {text: "贷款笔数", resolution: {status: "resolved", value: {codes: ["N"]}, metadata: {match: "exact"}}},
      ]}),
      analysisBindMetrics: () => Promise.resolve({items: [
        {code: "N", binding_ref: "signed-N", name: "贷款笔数", description},
      ]}),
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      originalMessage: "台账口径的贷款笔数", inquiryTargetContext: {version: 1},
    });
    const context = await inquiryTargetReference(request, []);
    expect(JSON.parse(context.split("\n").pop() ?? "") as unknown).toMatchObject({
      current_question_metrics: [{text: "贷款笔数", binding_ref: "N", description}],
    });
    expect(context).not.toContain("signed-N");
  });

  it("仅有待确认项也保留原词，不把候选当作已核实的查询引用", async () => {
    const analysisBindMetrics = vi.fn();
    const request = testRequestContext({
      matchMetricQuestion: () => Promise.resolve({mentions: [
        {text: "业务规模", resolution: {status: "needs_confirmation", metadata: {issue: "missing_value_basis"}}},
      ]}),
      analysisBindMetrics,
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      originalMessage: "看看业务规模", inquiryTargetContext: {version: 1},
    });
    const context = await inquiryTargetReference(request, []);
    expect(JSON.parse(context.split("\n").pop() ?? "") as unknown).toEqual({
      current_target: null, metric_terms_to_verify: ["业务规模"],
    });
    expect(analysisBindMetrics).not.toHaveBeenCalled();
  });

  it.each([
    {code: "ORG_PSON_DEDMDPT_BAL_CMP_SAMEPRD_INCRRNG", basis: "较同期增幅", encoding: "ratio"},
    {code: "ORG_PSON_DEDMDPT_BAL_CMPRPVSQRT_INCRRNG", basis: "较上季增幅", encoding: null},
  ])("切换到$basis时分别提供新旧指标及正式比较指标的单位和口径", async ({code, basis, encoding}) => {
    const rate = {code, name: `个人活期存款余额${basis}`, binding_ref: "signed-rate", unit: "%", value_basis: basis, value_encoding: encoding};
    const balance = {code: "BAL", name: "个人活期存款余额", binding_ref: "signed-balance", unit: "元", value_basis: "当日数"};
    const change = {code: "CHANGE", name: "个人活期存款余额较同期", binding_ref: "signed-change", unit: "元",
      value_basis: "较同期", base_metric_code: "BAL", comparison_period: "yoy"};
    const request = testRequestContext({
      resolveBusinessField: (_field: string, codes: string[]) => Promise.resolve({status: "resolved", value: {codes}}),
      matchMetricQuestion: async (question: string) => {
        const metric = question === baseline.sourceQuestion ? balance : rate;
        return {mentions: [{text: metric.name, resolution: {status: "resolved", value: {codes: [metric.code]}, metadata: {match: "exact"}}}]};
      },
      analysisBindMetrics: ([metricCode]: string[]) => Promise.resolve(metricCode === rate.code ? {items: [rate]} : {
        items: [balance], comparison_items: [change],
        growth_rate_items: [{...rate, base_metric_code: "BAL"}, {...rate, code: "OTHER", base_metric_code: "X"}],
      }),
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      originalMessage: `${rate.name}呢`, inquiryTargetContext: {version: 1, baseline},
    });
    const reference: unknown = JSON.parse((await inquiryTargetReference(request, [])).split("\n").at(-1) ?? "");
    const expectedRate = {binding_ref: code, unit: "%", value_basis: basis, ...(encoding && {value_encoding: encoding})};
    expect(reference).toMatchObject({
      current_question_metrics: [expectedRate],
      previous_question_metrics: [{binding_ref: "BAL", unit: "元", value_basis: "当日数",
        comparisons: [{binding_ref: "CHANGE", period: "yoy", unit: "元", value_basis: "较同期"}],
        growth_rates: [expectedRate]}],
    });
    if (!encoding) {
      expect(reference).not.toHaveProperty("current_question_metrics.0.value_encoding");
      expect(reference).not.toHaveProperty("previous_question_metrics.0.growth_rates.0.value_encoding");
    }
    expect(catalogBindingState(request)).not.toHaveProperty("code:OTHER");
    expect(reference).not.toHaveProperty("previous_question_metrics.0.value_encoding");
  });

  it("只换机构时单独保留继承的分析要求，新主题不继承", async () => {
    const { context } = fixture();
    const next = await resolveInquiryTarget({
      mode: "update", base_ref: baseline.ref,
      organizations: { mode: "replace", scope: "named", names: ["B"] },
    }, context);
    expect(readInquiryTargetSnapshot(next)).toMatchObject({
      sourceQuestion: "追问", analysisQuestion: baseline.sourceQuestion,
    });
    const different = await resolveInquiryTarget({
      mode: "update", base_ref: baseline.ref, topic: "营业收入",
    }, context);
    expect(different.analysisQuestion).toBeUndefined();
  });

  it("浏览器历史读取要核验目标和实际回执中点名排除的机构", () => {
    const cohort = {kind: "authorized_cohort", cohort: "rural_commercial_banks"};
    const sources = historySources([{
      kind: "analysis_evidence", status: "succeeded", tasks: [], org_codes: ["A"],
      inquiry_scope: {scope: {...cohort, exclude_codes: ["B"]}},
      inquiry_target_snapshot: {...baseline, organizations: {codes: ["A"], names: ["甲行"],
        scope: {...cohort, exclude_codes: ["B", "C"]}}},
    }], () => {throw new Error("历史来源无效");});
    expect(new Set(sources.organizationScopes.flat())).toEqual(new Set(["A", "B", "C"]));
  });

  it("历史目标中被排除的机构撤权后不再公开该目标", async () => {
    const resolveBusinessField = vi.fn(() => Promise.resolve({status: "resolved", value: {codes: ["A"]}}));
    const request = testRequestContext({resolveBusinessField} as unknown as BackendClient, new MemoryCommandBridge(), {
      originalMessage: "换一个月继续", inquiryTargetContext: {version: 1, baseline: {
        ...baseline, sourceQuestion: "扣除乙行后排名", organizations: {codes: ["A"], names: ["甲行"],
          scope: {kind: "authorized_cohort", cohort: "rural_commercial_banks", exclude_codes: ["B"]}},
      }},
    });
    const reference = await inquiryTargetReference(request, []);
    expect(resolveBusinessField.mock.calls[0]).toEqual(["organization", ["A", "B"]]);
    expect(reference).toContain('"current_target":null');
    expect(reference).not.toContain("扣除乙行");
  });

  it("按原问提供已确认的目录引用，追问可看见原范围，且同轮不重复匹配", async () => {
    const matchMetricQuestion = vi.fn((question: string) => Promise.resolve({
      mentions: question === baseline.sourceQuestion ? [
        { text: "存款余额", resolution: { status: "resolved", value: { codes: ["D"] }, metadata: { match: "exact" } } },
        { text: "相似项", resolution: { status: "resolved", value: { codes: ["X"] }, metadata: { match: "homophone" } } },
      ] : [],
    }));
    const analysisBindMetrics = vi.fn(() => Promise.resolve({ items: [
      { code: "D", name: "存款余额当日数", binding_ref: "signed-D" },
    ], comparison_items: [
      { code: "D_YOY", name: "存款余额较同期", binding_ref: "signed-D-YOY", base_metric_code: "D", comparison_period: "yoy" },
    ] }));
    const request = testRequestContext({
      resolveBusinessField: (_field: string, codes: string[]) => Promise.resolve({ status: "resolved", value: { codes } }),
      matchMetricQuestion, analysisBindMetrics,
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      originalMessage: "乙行呢", inquiryTargetContext: { version: 1, baseline },
    });
    const messages: AgentMessage[] = [
      { role: "user", content: "乙行呢", timestamp: 0 },
      {
        role: "toolResult", toolName: "metric_search", toolCallId: "lookup", timestamp: 0,
        isError: false, content: [],
        details: { kind: "analysis_catalog", status: "succeeded", binding_map: { k1: "signed-other" } },
      },
    ];
    const first = await inquiryTargetReference(request, messages);
    expect(JSON.parse(first.split("\n").at(-1)!)).toMatchObject({ previous_question_metrics: [{
      text: "存款余额", code: "D", name: "存款余额当日数", binding_ref: "D",
      comparisons: [{ period: "yoy", code: "D_YOY", binding_ref: "D_YOY" }],
    }] });
    expect(first).not.toContain("signed-D");
    expect(first).not.toContain("相似项");
    expect(catalogBindingState(request)["code:D"]).toBe("signed-D");
    expect(catalogBindingState(request)["code:D_YOY"]).toBe("signed-D-YOY");
    expect(catalogBindingState(request).k1).toBe("signed-other");
    expect(await inquiryTargetReference(request, messages)).toBe(first);
    expect(matchMetricQuestion).toHaveBeenCalledTimes(2);
    expect(analysisBindMetrics).toHaveBeenCalledExactlyOnceWith(["D"], { signal: undefined, includeComparisons: true, includeGrowthRates: true });
  });

  it("目录参考临时不可用时沿用普通问数，认证错误仍传播", async () => {
    const request = (failure: Error) => testRequestContext({
      matchMetricQuestion: () => Promise.reject(failure),
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      inquiryTargetContext: { version: 1 },
    });
    await expect(inquiryTargetReference(request(new TypeError("network unavailable")), []))
      .resolves.toContain('"current_target":null');
    const denied = new BackendApiError(403, "forbidden");
    await expect(inquiryTargetReference(request(denied), [])).rejects.toBe(denied);
  });

  it("全机构的空名单规范化为授权集合，不缩成空目标", async () => {
    const { context, resolveOrganizations } = fixture();
    const target = await resolveInquiryTarget({
      mode: "new", topic: "存款余额", time: { expression: "2026-07-31" },
      organizations: { mode: "replace", scope: "all_banks", names: [] },
    }, context);
    expect(resolveOrganizations).toHaveBeenCalledWith("all_banks", undefined);
    expect(target.organizations).toMatchObject({ codes: ["A", "B"] });
  });
  it.each([
    { scope: "named" as const, names: [] },
    { scope: "all_banks" as const, names: ["A"] },
  ])("机构范围与名单不一致仍拒绝：$scope", async (organizations) => {
    const { context, resolveOrganizations } = fixture();
    await expect(resolveInquiryTarget({
      mode: "new", topic: "存款余额", time: { expression: "2026-07-31" },
      organizations: { mode: "replace", ...organizations },
    }, context)).rejects.toMatchObject({ code: "INQUIRY_TARGET_INVALID" });
    expect(resolveOrganizations).not.toHaveBeenCalled();
  });
  it("只换机构时单独保留继承的分析要求，新主题不继承", async () => {
    const { context } = fixture();
    const next = await resolveInquiryTarget({
      mode: "update", base_ref: baseline.ref,
      organizations: { mode: "replace", scope: "named", names: ["B"] },
    }, context);
    expect(readInquiryTargetSnapshot(next)).toMatchObject({
      sourceQuestion: "追问", analysisQuestion: baseline.sourceQuestion,
    });
    const different = await resolveInquiryTarget({
      mode: "update", base_ref: baseline.ref, topic: "营业收入",
    }, context);
    expect(different.analysisQuestion).toBeUndefined();
  });

  it("按原问提供已确认的目录引用，追问可看见原范围，且同轮不重复匹配", async () => {
    const matchMetricQuestion = vi.fn((question: string) => Promise.resolve({
      mentions: question === baseline.sourceQuestion ? [
        { text: "存款余额", resolution: { status: "resolved", value: { codes: ["D"] }, metadata: { match: "exact" } } },
        { text: "相似项", resolution: { status: "resolved", value: { codes: ["X"] }, metadata: { match: "homophone" } } },
      ] : [],
    }));
    const analysisBindMetrics = vi.fn(() => Promise.resolve({ items: [
      { code: "D", name: "存款余额当日数", binding_ref: "signed-D" },
    ], comparison_items: [
      { code: "D_YOY", name: "存款余额较同期", binding_ref: "signed-D-YOY", base_metric_code: "D", comparison_period: "yoy" },
    ] }));
    const request = testRequestContext({
      resolveBusinessField: (_field: string, codes: string[]) => Promise.resolve({ status: "resolved", value: { codes } }),
      matchMetricQuestion, analysisBindMetrics,
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      originalMessage: "乙行呢", inquiryTargetContext: { version: 1, baseline },
    });
    const messages: AgentMessage[] = [
      { role: "user", content: "乙行呢", timestamp: 0 },
      {
        role: "toolResult", toolName: "metric_search", toolCallId: "lookup", timestamp: 0,
        isError: false, content: [],
        details: { kind: "analysis_catalog", status: "succeeded", binding_map: { k1: "signed-other" } },
      },
    ];
    const first = await inquiryTargetReference(request, messages);
    expect(JSON.parse(first.split("\n").at(-1)!)).toMatchObject({ previous_question_metrics: [{
      text: "存款余额", code: "D", name: "存款余额当日数", binding_ref: "D",
      comparisons: [{ period: "yoy", code: "D_YOY", binding_ref: "D_YOY" }],
    }] });
    expect(first).not.toContain("signed-D");
    expect(first).not.toContain("相似项");
    expect(catalogBindingState(request)["code:D"]).toBe("signed-D");
    expect(catalogBindingState(request)["code:D_YOY"]).toBe("signed-D-YOY");
    expect(catalogBindingState(request).k1).toBe("signed-other");
    expect(await inquiryTargetReference(request, messages)).toBe(first);
    expect(matchMetricQuestion).toHaveBeenCalledTimes(2);
    expect(analysisBindMetrics).toHaveBeenCalledExactlyOnceWith(["D"], { signal: undefined, includeComparisons: true, includeGrowthRates: true });
  });

  it("目录参考临时不可用时沿用普通问数，认证错误仍传播", async () => {
    const request = (failure: Error) => testRequestContext({
      matchMetricQuestion: () => Promise.reject(failure),
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      inquiryTargetContext: { version: 1 },
    });
    await expect(inquiryTargetReference(request(new TypeError("network unavailable")), []))
      .resolves.toContain('"current_target":null');
    const denied = new BackendApiError(403, "forbidden");
    await expect(inquiryTargetReference(request(denied), [])).rejects.toBe(denied);
  });

  it("新期间契约保留原表达并允许区间内最新，继承时不重新解释", async () => {
    const { context, resolveTime } = fixture();
    const calendar = { start: "2026-01-01", end: "2026-06-30" };
    resolveTime.mockResolvedValue({ date_selection: "available_in_range", ...calendar });
    const time = { expression: "上半年", calendar };
    const next = await resolveInquiryTarget({
      mode: "new", topic: "存款余额", time, selection: "latest_in_range",
      organizations: { mode: "replace", scope: "named", names: ["A"] },
    }, { ...context, timeContract: 2 });
    expect(next.time).toEqual({ date_selection: "latest_in_range", ...calendar });
    expect(readInquiryTargetSnapshot(next)?.time_request).toEqual(time);
    const continued = await resolveInquiryTarget({ mode: "continue", base_ref: next.ref },
      { ...context, baseline: next, timeContract: 2 });
    expect(continued.time).toEqual(next.time);
    expect(continued.time_request).toEqual(time);
  });
  it("新契约未指定期间时须显式声明空期间与最新策略", async () => {
    const { context, resolveTime } = fixture();
    resolveTime.mockResolvedValue({ date_selection: "latest_snapshot", anchor_date: "2026-11-04" });
    const next = await resolveInquiryTarget({
      mode: "new", topic: "存款余额", time: null, selection: "latest",
      organizations: { mode: "replace", scope: "named", names: ["A"] },
    }, { ...context, timeContract: 2 });
    expect(next.time).toEqual({ date_selection: "latest_snapshot", anchor_date: "2026-11-04" });
    expect(readInquiryTargetSnapshot(next)?.time_request).toBeNull();
  });
  it("明确期间不能被全局最新策略覆盖", async () => {
    const { context, resolveTime } = fixture();
    resolveTime.mockResolvedValue({ date_selection: "available_in_range", start: "2026-01-01", end: "2026-06-30" });
    await expect(resolveInquiryTarget({
      mode: "update", base_ref: baseline.ref, time: { expression: "上半年" }, selection: "latest",
    }, { ...context, timeContract: 2 })).rejects.toMatchObject({
      code: "INQUIRY_TARGET_INVALID", validationStage: "target_time_selection",
    });
  });
  it.each([
    { strategy: "exact" as const, dates: undefined },
    { strategy: "latest_in_range" as const, dates: ["2026-01-01", "2026-06-30"] },
    { strategy: "all_in_range" as const, dates: ["2026-01-01", "2026-06-30"] },
  ])("取数策略不能把连续期间变成单日或扩张离散日期：$strategy", async ({ strategy, dates }) => {
    const { context, resolveTime } = fixture();
    resolveTime.mockResolvedValue({ date_selection: dates ? "exact" : "available_in_range",
      start: "2026-01-01", end: "2026-06-30", ...(dates ? { dates } : {}) });
    await expect(resolveInquiryTarget({ mode: "update", base_ref: baseline.ref,
      time: { expression: dates ? "2026-01-01和2026-06-30" : "上半年" }, selection: strategy,
    }, { ...context, timeContract: 2 })).rejects.toMatchObject({
      code: "INQUIRY_TARGET_INVALID", validationStage: "target_time_selection",
    });
  });
  it("最近共同日期可随目标继承，也能显式切回各自最新；明确区间不能退为全局共同日", async () => {
    const {context, resolveTime} = fixture();
    const latest = {date_selection: "latest_snapshot", anchor_date: "2026-12-03"};
    resolveTime.mockResolvedValue(latest);
    const target = await resolveInquiryTarget({
      mode: "new", topic: "营业收入与利润总额", organizations: {mode: "replace", scope: "named", names: ["A"]},
      time: {expression: "最近"}, selection: "latest_common",
    }, context);
    expect(readInquiryTargetSnapshot(target)?.time).toEqual({...latest, date_selection: "latest_common"});
    const next = {...context, baseline: target};
    expect((await resolveInquiryTarget({mode: "continue", base_ref: target.ref}, next)).time).toEqual(target.time);
    expect((await resolveInquiryTarget({mode: "update", base_ref: target.ref, selection: "latest"}, next)).time).toEqual(latest);
    resolveTime.mockResolvedValue({date_selection: "available_in_range", start: "2026-07-01", end: "2026-07-31"});
    await expect(resolveInquiryTarget({
      mode: "update", base_ref: target.ref, time: {expression: "七月"}, selection: "latest_common",
    }, next)).rejects.toMatchObject({validationStage: "target_time_selection"});
  });
  it("新契约拒绝旧日期入口，旧冻结请求仍兼容", async () => {
    const change = { mode: "update" as const, base_ref: baseline.ref, date: "2026-06-30" };
    await expect(resolveInquiryTarget(change, { ...fixture().context, timeContract: 2 }))
      .rejects.toMatchObject({ code: "INQUIRY_TARGET_INVALID", validationStage: "target_time_contract" });
    expect((await resolveInquiryTarget(change, fixture().context)).time.start).toBe("2026-06-30");
  });
  it("新旧期间字段不能同时提交；空期间不能无策略执行", async () => {
    for (const fields of [
      { time: { expression: "六月" }, date: "2026-06-30" },
      { time: null },
    ]) await expect(resolveInquiryTarget({ mode: "update", base_ref: baseline.ref, ...fields },
      { ...fixture().context, timeContract: 2 })).rejects.toMatchObject({ code: "INQUIRY_TARGET_INVALID" });
  });
  it("日期换算仅随显式期间变更解析，后续继承实际规范期间", async () => {
    const { context, resolveTime } = fixture();
    const calendar = { start: "2026-01-01", end: "2026-10-31" };
    resolveTime.mockImplementation((value: string, converted?: DateModelValue) =>
      Promise.resolve({
        date_selection: "available_in_range",
        start: converted && "start" in converted ? converted.start : value,
        end: converted && "start" in converted ? converted.end : value,
      }),
    );
    const next = await resolveInquiryTarget(
      { mode: "update", base_ref: baseline.ref, date: "今年以来", date_calendar: calendar },
      context,
    );
    expect(next.time).toEqual({ date_selection: "available_in_range", ...calendar });
    const continued = await resolveInquiryTarget(
      { mode: "continue", base_ref: next.ref },
      { ...context, baseline: next },
    );
    expect(continued.time).toEqual(next.time);
    expect(baseline.time.start).toBe("2026-08-27");
  });
  it("没有日期原表达的换算不能替代沿用或修改目标", async () => {
    await expect(
      resolveInquiryTarget(
        {
          mode: "update",
          base_ref: baseline.ref,
          date_calendar: { start: "2026-01-01", end: "2026-10-31" },
        },
        fixture().context,
      ),
    ).rejects.toMatchObject({
      code: "INQUIRY_TARGET_INVALID",
      validationStage: "target_date_expression",
    });
  });
  it("只改日期时保留当前机构，不合并更早来源", async () => {
    const { context } = fixture();
    const next = await resolveInquiryTarget(
      { mode: "update", base_ref: baseline.ref, date: "2026-07-31" },
      context,
    );
    expect(next.organizations.codes).toEqual(["A"]);
    expect(next.time.start).toBe("2026-07-31");
    expect(next.parentRef).toBe(baseline.ref);
  });
  it("替换机构与追加比较是不同操作", async () => {
    const { context } = fixture();
    const replacement = await resolveInquiryTarget(
      {
        mode: "update",
        base_ref: baseline.ref,
        organizations: { mode: "replace", scope: "named", names: ["B"] },
      },
      context,
    );
    const comparison = await resolveInquiryTarget(
      {
        mode: "update",
        base_ref: baseline.ref,
        organizations: { mode: "add", scope: "named", names: ["B"] },
      },
      context,
    );
    expect(replacement.organizations.codes).toEqual(["B"]);
    expect(comparison.organizations.codes).toEqual(["A", "B"]);
    expect(comparison.time).toEqual(baseline.time);
  });
  it("明确双机构目标后改日期仍保留双机构", async () => {
    const { context } = fixture({
      ...baseline,
      organizations: { codes: ["A", "B"], names: ["甲", "乙"] },
    });
    const next = await resolveInquiryTarget(
      { mode: "update", base_ref: baseline.ref, date: "2026-07-31" },
      context,
    );
    expect(next.organizations.codes).toEqual(["A", "B"]);
  });
  it("基线过期不能默默沿用另一个目标", async () => {
    await expect(
      resolveInquiryTarget({ mode: "continue", base_ref: "other" }, fixture().context),
    ).rejects.toMatchObject({ code: "INQUIRY_TARGET_STALE" });
  });
  it("没有目标快照的存量会话不能从来源升级为目标", async () => {
    await expect(
      resolveInquiryTarget(
        { mode: "continue", base_ref: baseline.ref },
        { ...fixture().context, baseline: undefined },
      ),
    ).rejects.toMatchObject({ code: "INQUIRY_TARGET_STALE" });
    expect(
      readInquiryTargetSnapshot({ kind: "business_report", org_codes: ["A"] }),
    ).toBeUndefined();
  });
  it("新目标必须显式声明主题、机构和期间", async () => {
    await expect(
      resolveInquiryTarget({ mode: "new", topic: "贷款质量" }, fixture().context),
    ).rejects.toMatchObject({ code: "INQUIRY_TARGET_INVALID" });
    const next = await resolveInquiryTarget(
      {
        mode: "new",
        topic: "贷款质量",
        date: "2026-08-27",
        organizations: { mode: "replace", scope: "named", names: ["B"] },
      },
      fixture().context,
    );
    expect(next.parentRef).toBeUndefined();
    expect(next.topic).toBe("贷款质量");
  });
  it("沿用目标仍重新解析机构权限，不能把快照当授权票", async () => {
    const { context, resolveOrganizations } = fixture();
    resolveOrganizations.mockRejectedValueOnce(new Error("permission denied"));
    await expect(
      resolveInquiryTarget({ mode: "continue", base_ref: baseline.ref }, context),
    ).rejects.toThrow("permission denied");
  });
});

describe("追问复用本轮已鉴权读取的期间证据", () => {
  const latest = { date_selection: "latest_snapshot", anchor_date: "2026-11-11" };
  const previous = { ...baseline, time: latest };
  const target: InquiryTargetSnapshot = {
    ...baseline, ref: "target:current", operationId: "current", time: latest, parentRef: previous.ref,
  };
  const history: AgentMessage = {
    role: "toolResult", toolName: "metric_query", toolCallId: "previous-query", timestamp: 0,
    isError: false, content: [], details: { inquiry_target_snapshot: previous },
  };
  const question: AgentMessage = { role: "user", content: "上升还是下降了", timestamp: 1 };
  function read(time = latest, codes = ["A"]): Extract<AgentMessage, { role: "toolResult" }> {
    return {
      role: "toolResult", toolName: "analysis_read", toolCallId: "read", timestamp: 2,
      isError: false, content: [],
      details: {
        kind: "analysis_evidence", status: "succeeded", run_ref: "run:previous",
        execution_turn_id: "previous", scope_id: "previous", result_reused: true,
        inquiry_target_snapshot: previous, inquiry_reuse_target_ref: previous.ref,
        date_selection: time.date_selection, checked_on: time.anchor_date,
        analysis_date: "2026-08-27", org_codes: codes,
      },
    };
  }
  it("已重新读取的最新查询与本轮精确日期补查可共同交付，不改写原来源身份", () => {
    const historical = read();
    const exact: AgentMessage = {
      role: "toolResult", toolName: "metric_query", toolCallId: "compare", timestamp: 3,
      isError: false, content: [],
      details: {
        kind: "analysis_evidence", status: "succeeded", run_ref: "run:comparison",
        execution_turn_id: "current", inquiry_target_snapshot: target,
        inquiry_scope: target.organizations,
        inquiry_date: { date_selection: "exact", start: "2026-08-27", end: "2026-08-27" },
      },
    };
    expect(inquiryTargetCoverage([history, question, historical, exact], target)).toMatchObject({
      complete: true, covered_org_codes: ["A"], missing_queries: [],
    });
    expect(historical.details).toMatchObject({ execution_turn_id: "previous", result_reused: true });
    expect(inquiryTargetCoverage([history, question, exact], target).complete).toBe(false);
  });
  it("上一轮读过的证据不能代替本轮重新鉴权", () => {
    expect(inquiryTargetCoverage([history, read(), question], target).complete).toBe(false);
  });
  it("来源缺少真实目标身份、操作身份不一致或旧证明均不能覆盖", () => {
    for (const changes of [
      {inquiry_target_snapshot: undefined}, {execution_turn_id: "unrelated"},
      {scope_id: "unrelated"}, {inquiry_reuse_target_ref: "target:older"},
      {inquiry_scope_role: "reference"},
    ]) {
      const source = read();
      source.details = {...source.details as object, ...changes};
      expect(inquiryTargetCoverage([history, question, source], target).complete).toBe(false);
    }
  });
  it("读取失败、其他最新截止日或精确日期均不能证明当前最新目标", () => {
    const failed = { ...read(), isError: true };
    const oldAnchor = read({ ...latest, anchor_date: "2026-11-10" });
    const exact = read({ date_selection: "exact", anchor_date: "2026-11-11" });
    expect(inquiryTargetCoverage([history, question, failed, oldAnchor, exact], target).complete).toBe(false);
  });
  it("已读取的机构不能覆盖追加的比较机构", () => {
    expect(inquiryTargetCoverage([history, question, read()], {
      ...target, organizations: { codes: ["A", "B"], names: ["甲行", "乙行"] },
    })).toMatchObject({ covered_org_codes: ["A"], missing_org_codes: ["B"], complete: false });
  });
  it("同机构同期间的其他主题回读不能补足新目标或已变更主题", () => {
    const fresh = { ...target };
    delete fresh.parentRef;
    expect(inquiryTargetCoverage([history, question, read()], fresh).complete).toBe(false);
    expect(inquiryTargetCoverage([history, question, read()], {
      ...target, topic: "不良贷款余额",
    }).complete).toBe(false);
  });
  it("连续追问沿已有父目标关系复用来源，不依赖只支持一次追问的特例", () => {
    const intermediate = { ...target, ref: "target:middle", operationId: "middle" };
    const middle: AgentMessage = {
      ...history, details: { inquiry_target_snapshot: intermediate },
    };
    const source = read();
    source.details = {...source.details as object, inquiry_reuse_target_ref: intermediate.ref};
    expect(inquiryTargetCoverage([history, middle, question, source], {
      ...target, parentRef: intermediate.ref,
    }).complete).toBe(true);
  });
});

describe("明确日期集合按机构累计查询覆盖", () => {
  const dates = ["2026-06-30", "2026-07-31"];
  const target: InquiryTargetSnapshot = {
    ...baseline,
    organizations: { codes: ["A", "B"], names: ["甲行", "乙行"] },
    time: { date_selection: "exact", start: dates[0]!, end: dates[1]!, dates },
  };
  function receipt(
    codes: string[],
    time: InquiryTargetSnapshot["time"],
    status = "succeeded",
    snapshot = target,
  ): Extract<AgentMessage, {role: "toolResult"}> {
    return {
      role: "toolResult",
      toolName: "metric_query",
      toolCallId: `${codes.join("-")}:${time.start}`,
      timestamp: 0,
      isError: false,
      content: [],
      details: {
        kind: "analysis_evidence",
        status,
        run_ref: `run:${codes.join("-")}:${time.start}`,
        execution_turn_id: snapshot.operationId,
        inquiry_target_snapshot: snapshot,
        org_codes: codes,
        inquiry_scope: { codes, names: codes },
        inquiry_date: time,
        row_count: 0,
      },
    };
  }
  const day = (value: string) => ({ date_selection: "exact", start: value, end: value });

  const monthEnd = "2026-07-31";
  const monthEndTarget = {
    ...baseline,
    time: { date_selection: "latest_in_range", start: monthEnd, end: monthEnd },
  };
  it.each([day(monthEnd), { ...day(monthEnd), dates: [monthEnd] }])(
    "单日区间内取最新可由该机构当天的精确查询覆盖", (time) => {
      const result = receipt(["A"], time, "succeeded", monthEndTarget);
      expect(inquiryTargetCoverage([result], monthEndTarget)).toMatchObject({
        complete: true, covered_org_codes: ["A"], missing_queries: [],
      });
    },
  );
  it("其他机构、其他日期、失败和仅供参考的查询不能覆盖单日目标", () => {
    const reference = receipt(["A"], day(monthEnd), "succeeded", monthEndTarget);
    reference.details = { ...reference.details, inquiry_scope_role: "reference" };
    const results = [
      reference,
      receipt(["B"], day(monthEnd), "succeeded", monthEndTarget),
      receipt(["A"], day("2026-07-30"), "succeeded", monthEndTarget),
      receipt(["A"], day(monthEnd), "failed", monthEndTarget),
    ];
    expect(inquiryTargetCoverage(results, monthEndTarget)).toMatchObject({
      complete: false, covered_org_codes: [], missing_org_codes: ["A"],
    });
  });
  it("每个机构分别查完所有目标日期，包括正常空结果即可完成", () => {
    const messages = target.organizations.codes.flatMap((code) =>
      dates.map((date) => receipt([code], day(date))),
    );
    expect(inquiryTargetCoverage(messages, target)).toMatchObject({
      complete: true,
      covered_org_codes: ["A", "B"],
      missing_queries: [],
    });
  });
  it("只返回未完成机构的具体日期，不要求重查其他机构或已完成日期", () => {
    const messages = [receipt(["A", "B"], day(dates[0]!)), receipt(["A"], day(dates[1]!))];
    expect(inquiryTargetCoverage(messages, target)).toMatchObject({
      complete: false,
      covered_org_codes: ["A"],
      missing_org_codes: ["B"],
      missing_queries: [
        { org_code: "B", org_name: "乙行", time: { ...day(dates[1]!), dates: [dates[1]!] } },
      ],
    });
  });
  it("普通问数上下文提前只提示待查机构和期间，补齐后移除", async () => {
    const request = testRequestContext({
      resolveBusinessField: (_field: string, codes: string[]) => Promise.resolve({status: "resolved", value: {codes}}),
      matchMetricQuestion: () => Promise.resolve({mentions: []}),
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      operationId: target.operationId, inquiryTargetContext: {version: 1},
    });
    const messages = [receipt(["A", "B"], day(dates[0]!))];
    const reference = async (): Promise<unknown> => JSON.parse((await inquiryTargetReference(request, messages)).split("\n").at(-1)!);
    expect(await reference()).toHaveProperty("target_coverage.missing_queries", [
      {org_code: "A", org_name: "甲行", time: {...day(dates[1]!), dates: [dates[1]!]}},
      {org_code: "B", org_name: "乙行", time: {...day(dates[1]!), dates: [dates[1]!]}},
    ]);
    messages.push(receipt(["A"], day(dates[1]!)));
    expect(await reference()).toHaveProperty("target_coverage.missing_queries", [
      {org_code: "B", org_name: "乙行", time: {...day(dates[1]!), dates: [dates[1]!]}},
    ]);
    messages.push(receipt(["B"], day(dates[1]!)));
    expect(await reference()).not.toHaveProperty("target_coverage");
  });
  it("非目标日期、失败回执和未枚举的宽区间不能补足缺少日期", () => {
    const messages = [
      receipt(["A", "B"], day(dates[0]!)),
      receipt(["A", "B"], day(dates[1]!), "failed"),
      receipt(["A", "B"], day("2026-08-27")),
      receipt(["A", "B"], { date_selection: "exact", start: dates[0]!, end: dates[1]! }),
    ];
    expect(inquiryTargetCoverage(messages, target)).toMatchObject({
      complete: false,
      missing_queries: [
        { org_code: "A", time: { dates: [dates[1]!] } },
        { org_code: "B", time: { dates: [dates[1]!] } },
      ],
    });
  });
  it.each([
    { date_selection: "latest_snapshot", anchor_date: dates[1]! },
    { date_selection: "latest_in_range", start: dates[0]!, end: dates[1]! },
    { date_selection: "all_in_range", start: dates[0]!, end: dates[1]! },
  ])("分日查询不能替代$date_selection的执行语义", (time) => {
    const messages = dates.map((date) => receipt(["A", "B"], day(date)));
    expect(inquiryTargetCoverage(messages, { ...target, time })).toMatchObject({
      complete: false,
      missing_org_codes: ["A", "B"],
    });
  });
});

describe("最近时点以日期覆盖和有效事实共同证明", () => {
  const day = "2026-07-31";
  const anchor = "2026-12-02";
  const orgs = ["A", "B"];
  const metrics = ["P", "Q"];
  const target: InquiryTargetSnapshot = {
    ...baseline, organizations: { codes: orgs, names: ["甲", "乙"] },
    time: { date_selection: "latest_snapshot", anchor_date: anchor },
  };
  const spec = { dimension: "dates", org_codes: orgs, metric_codes: metrics, match: "any", page: 1 };
  const facts = orgs.flatMap(org_code => metrics.map(metric_code => ({
    ref: `${org_code}-${metric_code}`, type: "fact", org_code, metric_code, date: day, value: "0.00",
  })));
  function receipt(toolName: string, details: Record<string, unknown>): Extract<AgentMessage, {role: "toolResult"}> {
    return { role: "toolResult", toolCallId: toolName, toolName, timestamp: 1,
      content: [], isError: false, details: { status: "succeeded", execution_turn_id: target.operationId,
        inquiry_target_snapshot: target, ...details } };
  }
  function availability(overrides: Record<string, unknown> = {}) {
    return receipt("metric_availability", { kind: "data_availability", request: spec, mode: "overview",
      org_count: 2, metric_count: 2, groups: [{ scope: "any", date_count: 1, latest: day, dates: [day], has_more: false }],
      ...overrides });
  }
  function exact(overrides: Record<string, unknown> = {}) {
    return receipt("metric_query", { kind: "analysis_evidence", run_ref: "run:cases", org_codes: orgs,
      inquiry_date: { date_selection: "exact", start: day, end: day },
      metric_descriptors: metrics.map(code => ({ code })), evidence_items: facts, complete: true, ...overrides });
  }
  const complete = (messages: AgentMessage[]) => inquiryTargetCoverage(messages, target).complete;

  it("同日查实每家每项有效值，日期并集上界证明该日也是共同的最近日", () => {
    expect(complete([availability(), exact()])).toBe(true);
    // 日期列表可分页，正式回执的 latest 是分页前汇总的最大值。
    expect(complete([availability({ groups: [{scope: "any", date_count: 25, latest: day, dates: [day], has_more: true}] }), exact()])).toBe(true);
  });
  it("区间必须覆盖候选日至业务锚点；旧区间内最后一天不能充当全局最新", () => {
    expect(complete([availability({request: {...spec, start: day, end: anchor}}), exact()])).toBe(true);
    expect(complete([availability({request: {...spec, start: day, end: day}}), exact()])).toBe(false);
    expect(complete([availability({groups: [{scope: "any", latest: "2026-08-01", dates: [day]}]}), exact()])).toBe(false);
  });
  it("机构与指标分批取得的同日事实可以共同满足完整目标", () => {
    const byMetric = (code: string) => ({
      metric_descriptors: [{ code }], evidence_items: facts.filter(fact => fact.metric_code === code),
    });
    const byOrg = (code: string) => ({
      org_codes: [code], evidence_items: facts.filter(fact => fact.org_code === code),
    });
    expect(complete([availability(), exact(byMetric("P")), exact(byMetric("Q"))])).toBe(true);
    expect(complete([availability(), exact(byOrg("A")), exact(byOrg("B"))])).toBe(true);
    const partial = receipt("metric_query", {kind: "semantic_results", status: "partial",
      query_progress: {requested_metric_codes: metrics, pending_metric_codes: ["Q"]},
      results: [exact(byMetric("P")).details]});
    expect(complete([partial, availability({request: {...spec, metric_codes: ["P"]}, metric_count: 1})])).toBe(false);
    expect(complete([partial, availability(), exact(byMetric("Q"))])).toBe(true);
    for (const unusable of [
      { complete: false }, { inquiry_scope_role: "reference" }, { execution_turn_id: "other" },
      { inquiry_date: { date_selection: "exact", start: anchor, end: anchor } },
      { inquiry_target_snapshot: { ...target, time: { ...target.time, anchor_date: day } } },
      { metric_descriptors: [{ code: "P" }] }, { org_codes: ["A"] },
    ]) {
      expect(complete([availability(), exact(byMetric("P")), exact({ ...byMetric("Q"), ...unusable })])).toBe(false);
    }
    expect(complete([availability(), exact(byMetric("P")), exact(byMetric("P"))])).toBe(false);
  });
  it("日期登记及同日部分事实不能证明每个机构指标组合有数", () => {
    for (const values of [facts.slice(1), [...facts.slice(1), {...facts[0], type: "finding"}],
      [...facts.slice(1), {...facts[0], value: null}], [...facts.slice(1), {...facts[0], date: "2026-06-30"}]]) {
      expect(complete([availability(), exact({evidence_items: values})])).toBe(false);
    }
    expect(complete([availability({request: {...spec, org_codes: ["A"]}}), exact()])).toBe(false);
    expect(complete([availability({request: {...spec, metric_codes: ["X", "Q"]}}), exact()])).toBe(false);
    expect(complete([availability({request: {...spec, match: "all"}}), exact()])).toBe(false);
  });
  it("后续只探查并取得部分指标，不得缩减同一主目标此前已声明的指标集合", () => {
    const one = availability({ request: { ...spec, metric_codes: ["P"] }, metric_count: 1 });
    const oneFactSet = exact({ metric_descriptors: [{ code: "P" }], evidence_items: facts.filter(f => f.metric_code === "P") });
    expect(complete([availability(), one, oneFactSet])).toBe(false);
    expect(complete([one, exact({ complete: false }), oneFactSet])).toBe(false);
    expect(complete([availability(), exact({ complete: false })])).toBe(false);
  });
  it("其他轮次、独立来源或其他目标的记录不能补足本轮目标", () => {
    expect(complete([availability(), {role: "user", content: "继续", timestamp: 2}, exact()])).toBe(false);
    expect(complete([availability({execution_turn_id: "other"}), exact()])).toBe(false);
    expect(complete([availability({inquiry_target_snapshot: {...target, ref: "target:other"}}), exact()])).toBe(false);
    expect(complete([availability(), exact({inquiry_scope_role: "reference"})])).toBe(false);
    expect(complete([availability(), exact({org_codes: ["A"]})])).toBe(false);
  });
});
