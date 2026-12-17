import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { QueryDate } from "../src/inquiry/sourceConditions.js";
import type { DateModelValue } from "../src/business-context/types.js";
import { BackendApiError, type BackendClient } from "../src/backendClient.js";
import { historySources } from "../src/historySources.js";
import { inquiryTargetReference } from "../src/inquiry/targetContext.js";
import { catalogBindingState } from "../src/analysis/bindings.js";
import { createPartialAnalysisTool } from "../src/tools/partialAnalysis.js";
import { currentTurnEvidence } from "../src/answerEvidence.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";
import {
  inquiryDeliveryScope,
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

describe("普通问数目标变更", () => {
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
      analysisBindMetrics: async ([metricCode]: string[]) => metricCode === rate.code ? {items: [rate]} : {items: [balance], comparison_items: [change]},
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      originalMessage: `${rate.name}呢`, inquiryTargetContext: {version: 1, baseline},
    });
    const reference = JSON.parse((await inquiryTargetReference(request, [])).split("\n").at(-1)!);
    expect(reference.current_question_metrics).toMatchObject([{binding_ref: rate.code, unit: "%", value_basis: basis}]);
    expect(reference.current_question_metrics[0].value_encoding ?? null).toBe(encoding);
    expect(reference.previous_question_metrics).toMatchObject([{binding_ref: "BAL", unit: "元", value_basis: "当日数",
      comparisons: [{binding_ref: "CHANGE", period: "yoy", unit: "元", value_basis: "较同期"}]}]);
    expect(reference.previous_question_metrics[0]).not.toHaveProperty("value_encoding");
  });

  it("原问只命中基础指标时，独立签发同源增幅并保留未知单位，差额不变", async () => {
    const base = {code: "BAL", name: "业务余额", binding_ref: "signed-base", unit: "元", value_basis: "当日数"};
    const annual = {base_metric_code: "BAL", code: "YR", name: "业务余额较同期增幅", binding_ref: "signed-year",
      unit: "%", value_basis: "较同期增幅", value_encoding: "ratio"};
    const request = testRequestContext({
      matchMetricQuestion: () => Promise.resolve({mentions: [
        {text: base.name, resolution: {status: "resolved", value: {codes: [base.code]}, metadata: {match: "exact"}}},
      ]}),
      analysisBindMetrics: () => Promise.resolve({items: [base], comparison_items: [{
        ...base, code: "CHANGE", name: "业务余额较同期增量", binding_ref: "signed-change",
        base_metric_code: base.code, value_basis: "较同期", comparison_period: "yoy",
      }], growth_rate_items: [
        annual,
        {base_metric_code: "BAL", code: "QR", name: "业务余额较上季增幅", binding_ref: "signed-quarter",
          unit: null, value_basis: "较上季增幅", value_policy: "source_raw_v1"},
        {...annual, code: "FOREIGN", base_metric_code: "OTHER"},
      ]}),
    } as unknown as BackendClient, new MemoryCommandBridge(), {
      originalMessage: "业务余额的同比和较上季增幅分别是多少？", inquiryTargetContext: {version: 1},
    });
    const context = await inquiryTargetReference(request, []);
    const parsed: unknown = JSON.parse(context.split("\n").at(-1)!);
    expect(parsed).toMatchObject({current_question_metrics: [{
      binding_ref: "BAL", comparisons: [{binding_ref: "CHANGE", unit: "元", period: "yoy"}],
      growth_rates: [
        {binding_ref: "YR", unit: "%", value_basis: "较同期增幅", value_encoding: "ratio"},
        {binding_ref: "QR", unit: null, value_basis: "较上季增幅", value_policy: "source_raw_v1"},
      ],
    }]});
    expect(parsed).not.toHaveProperty("current_question_metrics.0.growth_rates.1.value_encoding");
    expect(context).not.toMatch(/signed-|FOREIGN/);
    expect(catalogBindingState(request)).toMatchObject({"code:YR": "signed-year", "code:QR": "signed-quarter"});
    expect(catalogBindingState(request)).not.toHaveProperty("code:FOREIGN");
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

  it.each(["matched", "searched"] as const)("沿用原筛选范围 %s 时新获权的机构不能进入，失权不能少查", async filter_scope => {
    const prior: InquiryTargetSnapshot = {...baseline, organizations: {codes:["A","B"], names:["甲","乙"],
      scope:{kind:"authorized_cohort", cohort:"rural_commercial_banks"}}};
    const {context, resolveOrganizations} = fixture(prior);
    const options = {...context, previousFilter:{targetRef:prior.ref, codes:["A"]}};
    const change = {mode:"continue" as const,base_ref:prior.ref, filter_scope};
    resolveOrganizations.mockImplementation((scope, names) => {
      const codes = scope === "all_banks" ? ["A", "B", "C"] : names ?? [];
      return Promise.resolve({codes, names:codes});
    });
    const snapshot = await resolveInquiryTarget(change, options);
    expect(snapshot.organizations.codes).toEqual(filter_scope === "searched" ? ["A","B"] : ["A"]);
    expect(snapshot.organizations.scope).toBeUndefined();
    resolveOrganizations.mockResolvedValue({codes:["B"],names:["乙"]});
    await expect(resolveInquiryTarget(change, options)).rejects.toMatchObject({code:"INQUIRY_TARGET_SCOPE_CHANGED"});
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
    // 孤立 binding_map 没有对应的目录候选，不能借回读授权给 k1。
    expect(catalogBindingState(request).k1).toBeUndefined();
    expect(await inquiryTargetReference(request, messages)).toBe(first);
    expect(matchMetricQuestion).toHaveBeenCalledTimes(2);
    expect(analysisBindMetrics).toHaveBeenCalledExactlyOnceWith(["D"],
      { signal: undefined, includeComparisons: true, includeGrowthRates: true });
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
  it("跨轮显式改查全局最新解析本轮业务日。未要求改期、同轮重试和显式期间不变", async () => {
    const prior = {...baseline, time_request:{expression:"上一次指定日"}};
    const { context, resolveTime } = fixture(prior);
    const latest = {date_selection:"latest_snapshot", anchor_date:"2026-11-04"};
    resolveTime.mockResolvedValue(latest);
    const update = {mode:"update" as const, base_ref:baseline.ref};
    const current = {...context, timeContract:3 as const};
    expect((await resolveInquiryTarget({...update, topic:"新指标"}, current)).time).toEqual(baseline.time);
    expect(resolveTime).not.toHaveBeenCalled();
    const result = await resolveInquiryTarget({...update, selection:"latest"}, current);
    expect(result.time).toEqual(latest);
    expect(result.time_request).toBeNull();
    expect(result.organizations.codes).toEqual(baseline.organizations.codes);
    expect(resolveTime.mock.calls).toEqual([["latest"]]);
    await expect(resolveInquiryTarget({...update, selection:"latest"},
      {...current, operationId:prior.operationId})).rejects.toMatchObject({validationStage:"target_time_selection"});
    resolveTime.mockResolvedValue({...prior.time});
    await expect(resolveInquiryTarget({...update, time:{expression:"原来那天"}, selection:"latest"},
      current)).rejects.toMatchObject({validationStage:"target_time_selection"});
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
        start: converted?.start ?? value,
        end: converted?.end ?? value,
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

  it("只给操作与名单即可追加，逐项覆盖仍按已核验机构绑定", async () => {
    const {context} = fixture();
    const change = {mode: "update" as const, base_ref: baseline.ref,
      organizations: {mode: "add" as const, names: ["B"]},
      required_metrics: [{metric_code: "P", org_names: ["B"]}, {metric_code: "Q", org_names: ["A"]}]};
    const added = await resolveInquiryTarget(change, context);
    expect(added.organizations.codes).toEqual(["A", "B"]);
    expect(added.required_metrics).toEqual([{metric_code: "P", org_codes: ["B"]}, {metric_code: "Q", org_codes: ["A"]}]);
    await expect(resolveInquiryTarget({...change, required_metrics: change.required_metrics.slice(1)}, context))
      .rejects.toMatchObject({validationStage: "target_required_metrics"});
    await expect(resolveInquiryTarget({...change, organizations: {mode: "replace", names: ["B"]}}, context))
      .rejects.toMatchObject({validationStage: "target_required_metrics"});
    await expect(resolveInquiryTarget({...change, organizations: {mode: "add"}}, context))
      .rejects.toMatchObject({code: "INQUIRY_TARGET_INVALID"});
  });

  it.each(["replace", "add"] as const)("单机构历史显式限定自己和省略范围时，%s 继承相同的要求", async mode => {
    const goal = {metric_code: "P", comparisons: ["yoy" as const], comparison_role: "rate" as const};
    const change = {mode: "update" as const, base_ref: baseline.ref, organizations: {mode, names: ["B"]}};
    for (const previous of [goal, {...goal, org_codes: ["A"]}]) {
      const {context} = fixture({...baseline, required_metrics: [previous]});
      const result = await resolveInquiryTarget(change, context);
      expect(result.required_metrics).toEqual([goal]);
      expect(result.organizations.codes).toEqual(mode === "replace" ? ["B"] : ["A", "B"]);
      expect(result.time).toEqual(baseline.time);
    }
    const paired = fixture({...baseline, organizations: {codes: ["A", "C"], names: ["甲", "丙"]},
      required_metrics: [{...goal, org_codes: ["A"]}, {metric_code: "Q", org_codes: ["C"]}]}).context;
    await expect(resolveInquiryTarget(change, paired)).rejects.toMatchObject({validationStage: "target_required_metrics"});
  });

  it("两家比较追加机构时沿用同日同指标，之后还能单独看一家", async () => {
    const order = {metric_code: "P", relation: "order" as const};
    const {context} = fixture({...baseline, organizations: {codes: ["A", "B"], names: ["甲", "乙"]},
      required_metrics: [order]});
    const change = {mode: "update" as const, base_ref: baseline.ref, organizations: {mode: "add" as const, names: ["C"]}};
    // 由两家变为整组后，模型须根据本轮要求区分继续比较和只列数，不能代替用户选。
    await expect(resolveInquiryTarget(change, context)).rejects.toThrow(/required_metrics.*relation/u);
    await expect(resolveInquiryTarget({...change, organizations: {mode: "replace", names: ["B", "A", "C"]}}, context))
      .rejects.toMatchObject({validationStage: "target_required_metrics"});
    const expanded = await resolveInquiryTarget({...change, required_metrics: [order]}, context);
    expect(readInquiryTargetSnapshot(expanded)).toMatchObject({
      organizations: {codes: ["A", "B", "C"]}, time: baseline.time,
    });
    const coverage = inquiryTargetCoverage([], expanded);
    expect(coverage.required_observations).toEqual([{...order, org_codes: ["A", "B", "C"], dates: ["2026-08-27"]}]);
    expect(coverage.missing_queries).toContainEqual(expect.objectContaining({org_code: "C", metric_codes: ["P"]}));
    expect(coverage.complete).toBe(false);
    const next = await resolveInquiryTarget({
      mode: "update", base_ref: expanded.ref, organizations: {mode: "replace", names: ["B"]},
    }, {...context, baseline: expanded, operationId: "next"});
    expect(next.required_metrics).toEqual([{metric_code: "P"}]);
    expect(next.organizations.codes).toEqual(["B"]);
    expect(next.time).toEqual(baseline.time);
    expect(context.baseline.required_metrics).toEqual([order]);
    const two = await resolveInquiryTarget({...change, organizations: {mode: "replace", names: ["B", "C"]}}, context);
    expect(two.required_metrics).toEqual([order]);
    const values = await resolveInquiryTarget({...change, required_metrics: [{metric_code: "P"}]}, context);
    expect(values.required_metrics).toEqual([{metric_code: "P"}]);
    expect(inquiryDeliveryScope(inquiryTargetCoverage([], values)).required_observations).toEqual([
      {metric_code: "P", org_codes: ["A", "B", "C"], dates: [baseline.time.start]},
    ]);

    // 不能将其他指标或指定的三家当成一对。
    await expect(resolveInquiryTarget({...change, required_metrics: [{...order, metric_code: "Q"}]}, context))
      .rejects.toMatchObject({validationStage: "target_required_metrics"});
    await expect(resolveInquiryTarget({...change, required_metrics: [{...order, org_names: ["A", "B", "C"]}]}, context))
      .rejects.toMatchObject({validationStage: "target_required_metrics"});
    const result = await resolveInquiryTarget({...change, required_metrics: [
      {...order, org_names: ["A", "C"]}, {...order, org_names: ["B", "C"]},
    ]}, context);
    expect(result.required_metrics).toEqual([{...order, org_codes: ["A", "C"]}, {...order, org_codes: ["B", "C"]}]);
  });

  it.each(["add", "replace"] as const)("上次名单还有未确认机构时，%s 也要区分继续比较和只列数", async mode => {
    const {context} = fixture({...baseline,
      organizations: {codes: ["A", "B"], names: ["甲", "乙"], unresolved_names: ["待核对"]},
      required_metrics: [{metric_code: "P", relation: "order"}]});
    const change = {mode: "update" as const, base_ref: baseline.ref,
      organizations: {mode, names: mode === "add" ? ["C"] : ["A", "B", "C"]}};
    await expect(resolveInquiryTarget(change, context)).rejects.toThrow(/required_metrics.*relation/u);
    const values = await resolveInquiryTarget({...change, required_metrics: [{metric_code: "P"}]}, context);
    expect(values.required_metrics).toEqual([{metric_code: "P"}]);
    expect(values.organizations.codes).toEqual(["A", "B", "C"]);
    expect(values.organizations.unresolved_names).toEqual(mode === "add" ? ["待核对"] : undefined);
  });

  it("追加机构不改写显式配对，只扩展面向全体的指标", async () => {
    const pair = {metric_code: "P", relation: "order" as const, org_codes: ["A", "B"]};
    const {context} = fixture({...baseline, organizations: {codes: ["A", "B"], names: ["甲", "乙"]},
      required_metrics: [pair, {metric_code: "Q"}]});
    const expanded = await resolveInquiryTarget({
      mode: "update", base_ref: baseline.ref, organizations: {mode: "add", names: ["C"]},
    }, context);
    expect(inquiryTargetCoverage([], expanded).required_observations).toEqual([
      {...pair, dates: [baseline.time.start]},
      {metric_code: "Q", org_codes: ["A", "B", "C"], dates: [baseline.time.start]},
    ]);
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
        inquiry_scope: { codes, names: codes },
        inquiry_date: time,
        row_count: 0,
      },
    };
  }
  const day = (value: string) => ({ date_selection: "exact", start: value, end: value });

  it("比较后追加机构必须覆盖新增机构的同日指标，原两家查齐仍有缺口", async () => {
    const {context} = fixture({...baseline, organizations: target.organizations, required_metrics: [
      {metric_code: "P", relation: "order"},
    ]});
    const expanded = await resolveInquiryTarget({
      mode: "update", base_ref: baseline.ref, organizations: {mode: "add", names: ["C"]},
      required_metrics: [{metric_code: "P", relation: "order"}],
    }, context);
    const query = (codes: string[], code: string) => {
      const result = receipt(codes, baseline.time, "succeeded", expanded);
      result.details = {...result.details as object, metric_descriptors: [{code}]};
      return result;
    };
    const messages = [query(["A", "B"], "P"), query(["C"], "Q")];
    expect(inquiryTargetCoverage(messages, expanded)).toMatchObject({
      complete: false, missing_queries: [{org_code: "C", metric_codes: ["P"]}],
      required_observations: [{metric_code: "P", relation: "order", org_codes: ["A", "B", "C"], dates: [baseline.time.start]}],
    });
    expect(inquiryTargetCoverage([...messages, query(["C"], "P")], expanded)).toMatchObject({
      complete: true, missing_queries: [],
    });
  });

  it("追加后按本轮同一批原值选相邻比较，历史不固化配对，缺数时不漏第三家", async () => {
    const order = {metric_code: "P", relation: "order" as const};
    const {context} = fixture({...baseline, organizations: target.organizations, required_metrics: [order]});
    const expanded = await resolveInquiryTarget({
      mode: "update", base_ref: baseline.ref, organizations: {mode: "add", names: ["C"]}, required_metrics: [order],
    }, context);
    const codes = ["A", "B", "C"];
    const query = (values: string[], extra: object = {}) => {
      const result = receipt(codes, baseline.time, "succeeded", expanded);
      result.details = {...result.details as object, org_codes: codes, metric_descriptors: [{code: "P"}],
        evidence_items: values.map((value, i) => ({ref: "f" + i, type: "fact", date: baseline.time.start,
          metric_code: "P", value, org_code: codes[i]})), ...extra};
      return result;
    };
    const scope = (...messages: ReturnType<typeof query>[]) =>
      inquiryDeliveryScope(inquiryTargetCoverage(messages, expanded), undefined, context, messages);
    const pair = (...org_codes: string[]) => ({...order, org_codes, dates: [baseline.time.start]});
    const inputs = ["9007199254740992.1", "-1", "9007199254740992.2"];
    expect(scope(query(inputs))).toEqual({required_observations: [pair("C", "A"), pair("A", "B")]});
    expect(scope(query(["-2", "0", "0"]))).toEqual({required_observations: [pair("B", "C"), pair("C", "A")]});
    expect(expanded.required_metrics).toEqual([order]);
    const gap = {required_observations: [pair("A", "B"), pair("B", "C")], planning_gaps: [expect.any(String)]};
    expect(scope(query(inputs.slice(0, 2)))).toMatchObject(gap);
    expect(scope(query(["-1", "非法值", "5"]))).toMatchObject(gap);
    for (const invalid of [
      {execution_turn_id: "previous"}, {execution_turn_id: undefined, scope_id: context.operationId},
      {scope_id: "previous"}, {inquiry_scope_role: "reference"}, {tasks: [{status: "failed"}]},
      {withdrawn_refs: ["f0"]}, {metric_descriptors: [{code: "Q"}]},
      {inquiry_scope: {codes: ["A", "B"]}}, {inquiry_date: day("2026-08-26")},
    ]) expect(scope(query(inputs, invalid))).toMatchObject(gap);
    expect(scope(query(inputs.slice(0, 2)), query(inputs, {withdrawn_refs: ["f0", "f1"]}))).toMatchObject(gap);
  });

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
  it("任务失败不能由同机构同日的其他指标覆盖，补查成功才清除缺口", () => {
    function query(code: string, status: string) {
      const result = receipt(["A"], day(monthEnd), "succeeded", monthEndTarget);
      result.details = {...(result.details as Record<string, unknown>), metric_descriptors: [{code}], tasks: [{status}]};
      return result;
    }
    const messages = [query("M1", "succeeded"), query("M2", "failed")];
    expect(inquiryTargetCoverage(messages, monthEndTarget).complete).toBe(false);
    expect(inquiryTargetCoverage([...messages, query("M2", "succeeded")], monthEndTarget).complete).toBe(true);
  });
  it("模型超时仍传递本轮已接纳的目标和未查询的坐标", async () => {
    const analysisReport = vi.fn(async () => ({kind: "business_report", status: "succeeded", public_answer: "部分交付"}));
    const request = testRequestContext({analysisReport} as unknown as BackendClient, new MemoryCommandBridge());
    request.executionFlow = "inquiry_v1";
    const scope = {...target, operationId: request.operationId, required_metrics: [{metric_code: "P"}, {metric_code: "Q"}]};
    const first = receipt(["A"], target.time, "succeeded", scope);
    first.details = {...first.details as object, org_codes: ["A"], metric_descriptors: [{code: "P"}],
      evidence_items: [{ref: "id", type: "fact", metric_code: "P", org_code: "A"}]};
    request.turnMessages = async () => [first];
    request.answerEvidence = async () => currentTurnEvidence([first]);
    await runTool(createPartialAnalysisTool(), {reason: "model_timeout"}, request);
    expect(analysisReport).toHaveBeenCalledWith(expect.objectContaining({
      required_observations: ["P", "Q"].map(metric_code => ({metric_code, org_codes: ["A", "B"], dates})),
      planning_gaps: expect.arrayContaining([expect.stringContaining("乙行")]),
    }), expect.anything());
  });
  it("两家机构各查一个不同指标，不能证明两家都已查齐；辅助取证不补足主任务", () => {
    const one = (org: string, metric: string, reference = false) => {
      const result = receipt([org], target.time);
      result.details = {...result.details as object, metric_descriptors: [{code: metric}],
        ...(reference ? {inquiry_scope_role: "reference"} : {})};
      return result;
    };
    const messages = [one("A", "P"), one("B", "Q"), one("B", "P", true)];
    expect(inquiryTargetCoverage(messages, target)).toMatchObject({
      complete: false, missing_queries: [{org_code: "A", metric_codes: ["Q"]}, {org_code: "B", metric_codes: ["P"]}],
    });
    expect(inquiryTargetCoverage([...messages, one("B", "P"), one("A", "Q")], target).complete).toBe(true);
  });
  it("已声明的必答项按机构分别核验，首次就遗漏的指标和期别也保留", () => {
    const specific = {...target, required_metrics: [
      {metric_code: "P", org_codes: ["A"]}, {metric_code: "Q", org_codes: ["B"]},
    ]};
    const first = receipt(["A"], target.time, "succeeded", specific);
    first.details = {...first.details as object, metric_descriptors: [{code: "P"}]};
    const second = receipt(["B"], target.time, "succeeded", specific);
    second.details = {...second.details as object, metric_descriptors: [{code: "Q"}]};
    expect(inquiryTargetCoverage([first], specific)).toMatchObject({
      complete: false, missing_queries: [{org_code: "B", metric_codes: ["Q"]}],
    });
    expect(inquiryTargetCoverage([first, second], specific)).toMatchObject({
      complete: true, required_observations: [
        {metric_code: "P", org_codes: ["A"], dates}, {metric_code: "Q", org_codes: ["B"], dates},
      ],
    });
  });
  it.each(["exact", "latest_common"] as const)("授权集合仍要求每个已声明指标，榜单不逐家展示 %s", selection => {
    const scope: InquiryTargetSnapshot = {
      ...target, required_metrics: [{metric_code: "P"}, {metric_code: "Q"}],
      organizations: {...target.organizations, scope: {kind: "authorized_cohort", cohort: "rural_commercial_banks"}},
      time: selection === "exact" ? target.time : {date_selection: selection, anchor_date: "2026-08-01"},
    };
    const query = (codes: string[]) => {
      const result = receipt(["A", "B"], scope.time, "succeeded", scope);
      result.details = {...result.details as object, date_selection: selection, org_codes: ["A", "B"],
        metric_descriptors: codes.map(code => ({code, binding_ref: code})),
        plan: {steps: [{method: "ranking", metric_refs: codes}]}};
      return result;
    };
    expect(inquiryTargetCoverage([query(["P"])], scope).complete).toBe(false);
    expect(inquiryTargetCoverage([query(["P", "Q"])], scope)).toMatchObject({
      complete: true, required_observations: [{metric_code: "P", aggregate: true}, {metric_code: "Q", aggregate: true}],
    });
  });
  it("独立查询方法不能用夹带的期间冒充比较，目录签发的差额可以按期覆盖", () => {
    const scope: InquiryTargetSnapshot = {...target, required_metrics: [{metric_code: "P", comparisons: ["mom", "yoy"]}]};
    const query = (method: string, metric: Record<string, string> = {code: "P"}) => {
      const result = receipt(["A", "B"], scope.time, "succeeded", scope);
      result.details = {...result.details as object, metric_descriptors: [{...metric, binding_ref: "ref"}],
        plan: {steps: [{method, metric_refs: ["ref"], comparisons: ["mom", "yoy"]}]}};
      return result;
    };
    for (const method of ["observe", "ranking"]) expect(inquiryTargetCoverage([query(method)], scope).complete).toBe(false);
    expect(inquiryTargetCoverage([query("compare")], scope).complete).toBe(true);
    const formal = (period: string) => query("observe", {code: "P." + period, base_metric_code: "P", comparison_period: period});
    expect(inquiryTargetCoverage([formal("mom")], scope).complete).toBe(false);
    expect(inquiryTargetCoverage([formal("mom"), formal("yoy")], scope).complete).toBe(true);
  });
  it("追问点名正式增量时，分开核验当期值、已发布的增量与增量的二次比较", async () => {
    const scope = await resolveInquiryTarget({
      mode: "update", base_ref: baseline.ref,
      required_metrics: [{metric_code: "P"}, {metric_code: "D"}],
    }, fixture().context);
    const query = (code: string, extra: Record<string, unknown> = {}) => {
      const result = receipt(["A"], scope.time, "succeeded", scope);
      result.details = {...result.details as object, tasks: [{status: "succeeded"}],
        plan: {steps: [{method: "observe", metric_refs: [code]}]},
        metric_descriptors: [{code, binding_ref: code, ...(code === "D" ? {
          base_metric_code: "P", comparison_period: "yoy", value_basis: "较同期",
        } : {})}], ...extra};
      return result;
    };
    const current = query("P"), change = query("D");
    expect(inquiryTargetCoverage([change], scope).missing_queries).toMatchObject([{metric_codes: ["P"]}]);
    for (const extra of [{tasks: [{status: "failed"}]}, {inquiry_scope_role: "reference"}]) {
      expect(inquiryTargetCoverage([current, query("D", extra)], scope).missing_queries)
        .toMatchObject([{metric_codes: ["D"]}]);
    }
    expect(inquiryTargetCoverage([current, change], {
      ...scope, required_metrics: [{metric_code: "D", comparison_basis: "period_values", comparisons: ["yoy"]}],
    }).complete).toBe(false);
    const required = scope.required_metrics?.map(item => ({...item, org_codes: ["A"], dates: ["2026-08-27"]}));
    expect(inquiryTargetCoverage([current, query("D", {data_availability: {status: "no_records"}})], scope))
      .toMatchObject({complete: true, required_observations: required});
  });
  it("专题的必答项沿用到后续缩小机构的提问，目录缺项补查后核销", async () => {
    const scope = {...target, required_metrics: [{metric_code: "P"}, {metric_code: "Q"}]};
    const topic = receipt(["A", "B"], target.time, "succeeded", scope);
    topic.toolName = "topic_query";
    topic.details = {...topic.details as object, metric_descriptors: [{code: "P"}],
      topic_execution: {required_metric_codes: ["P", "Q"], unbound_metric_codes: ["Q"]}};
    const supplement = receipt(["A", "B"], target.time, "succeeded", scope);
    supplement.details = {...supplement.details as object, metric_descriptors: [{code: "Q"}]};
    expect(inquiryTargetCoverage([topic], scope)).toMatchObject({complete: false, missing_queries: []});
    expect(inquiryTargetCoverage([topic, supplement], scope).complete).toBe(true);
    const next = await resolveInquiryTarget({
      mode: "update", base_ref: scope.ref, organizations: {mode: "replace", scope: "named", names: ["A"]},
    }, fixture(scope).context);
    const one = receipt(["A"], next.time, "succeeded", next);
    one.details = {...one.details as object, metric_descriptors: [{code: "P"}]};
    expect(inquiryTargetCoverage([one], next)).toMatchObject({
      complete: false, missing_queries: [{org_code: "A", metric_codes: ["Q"]}],
    });
  });
  it("日期和指标必须在同一个取数回执上吻合，不能分别满足", () => {
    const messages = dates.map((date, index) => {
      const result = receipt(["A", "B"], day(date));
      result.details = {...result.details as object, metric_descriptors: [{code: index ? "Q" : "P"}]};
      return result;
    });
    expect(inquiryTargetCoverage(messages, target).complete).toBe(false);
  });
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

  describe("指定单家机构在授权集合内的共同日排名", () => {
    const focus = { ...baseline, time: { date_selection: "latest_common", anchor_date: anchor } };
    const cohort = {
      codes: orgs, names: ["甲", "乙"], scope_fingerprint: "current",
      scope: { kind: "authorized_cohort", cohort: "rural_commercial_banks" },
    };
    const rank = (overrides: Record<string, unknown> = {}) => exact({
      inquiry_target_snapshot: focus, inquiry_date: focus.time, date_selection: "latest_common",
      inquiry_scope: cohort, actual_dates: [day], plan: { steps: [{ method: "ranking" }] },
      ...overrides,
    });
    it("授权同业完整查空仅支持交付已签发缺口，拒绝未完成、冲突和无依据的空行", () => {
      const gap = {complete: false, row_count: 0, actual_dates: [],
        plan: {steps: [{method: "ranking"}], requirements: [{id: "q1"}]},
        requirement_dispositions: [{id: "q1", status: "gap", reason: "没有共同日", step_ids: ["s1"]}],
        evidence_items: [{ref: "g", type: "gap", display: "没有共同日"}]};
      expect(inquiryTargetCoverage([rank(gap)], focus)).toMatchObject({complete: true, common_run_ref: "run:cases"});
      for (const extra of [{inquiry_issues: [{status: "unfinished"}]}, {has_fact_conflicts: true},
        {requirement_dispositions: []}, {evidence_items: []}, {actual_dates: [day]},
        {inquiry_scope: {...cohort, scope_fingerprint: ""}}, {evidence_items: [...gap.evidence_items, facts[0]]}])
        expect(inquiryTargetCoverage([rank({...gap, ...extra})], focus).complete).toBe(false);
    });
    it("整组同日均有数时保留排名来源，只记主目标已覆盖", () => {
      expect(inquiryTargetCoverage([rank({ org_codes: ["B", "A"] })], focus)).toMatchObject({
        complete: true, common_run_ref: "run:cases", covered_org_codes: ["A"], missing_queries: [],
      });
    });
    it("普通查询、混合方法及其他目标不能借排名集合扩大共同日范围", () => {
      for (const overrides of [
        { plan: { steps: [{ method: "observe" }] } },
        { plan: { steps: [{ method: "ranking" }, { method: "filter" }] } },
        { plan: { steps: [] } }, { inquiry_scope_role: "reference" }, { scope_id: "other" },
        { inquiry_target_snapshot: { ...focus, ref: "target:other" } },
        { inquiry_target_snapshot: { ...focus, topic: "另一主题" } },
        { inquiry_date: { ...focus.time, anchor_date: day } },
      ]) expect(inquiryTargetCoverage([rank(overrides)], focus).complete).toBe(false);
    });
    it("集合须经授权、完整对应回执并包含主目标", () => {
      for (const inquiry_scope of [
        { codes: orgs, names: cohort.names }, { ...cohort, scope_fingerprint: "" },
        { ...cohort, codes: ["A", "C"] }, { ...cohort, codes: ["A", "A"] },
        { ...cohort, scope: { ...cohort.scope, exclude_codes: ["A"] } },
        { ...cohort, unresolved_names: ["丙"] },
      ]) expect(inquiryTargetCoverage([rank({ inquiry_scope })], focus).complete).toBe(false);
      expect(inquiryTargetCoverage([rank({ org_codes: ["A"] })], focus).complete).toBe(false);
      const outside = { ...focus, organizations: { codes: ["C"], names: ["丙"] } };
      expect(inquiryTargetCoverage([rank({ inquiry_target_snapshot: outside })], outside).complete).toBe(false);
    });
    it("缺少任一机构或指标实值、分日或部分成功时不证明全组共同日", () => {
      for (const overrides of [
        { complete: false }, { actual_dates: [day, anchor] }, { evidence_items: facts.slice(1) },
        { evidence_items: facts.slice(0, -1) }, { evidence_items: [...facts.slice(1), { ...facts[0], value: "" }] },
      ]) expect(inquiryTargetCoverage([rank(overrides)], focus).complete).toBe(false);
    });
    it("不同排名范围或普通单家查询即使同日也不能合并为共同日证明", () => {
      const single = (code: string, overrides: Record<string, unknown> = {}) => rank({
        run_ref: code, metric_descriptors: [{ code }], evidence_items: facts.filter(f => f.metric_code === code),
        ...overrides,
      });
      const first = single("P");
      expect(inquiryTargetCoverage([first, single("Q")], focus).complete).toBe(true);
      expect(inquiryTargetCoverage([first, single("Q", {
        inquiry_scope: { ...cohort, scope_fingerprint: "changed" },
      })], focus).complete).toBe(false);
      expect(inquiryTargetCoverage([first, single("Q", {
        org_codes: ["A"], inquiry_scope: focus.organizations, plan: { steps: [{ method: "observe" }] },
      })], focus).complete).toBe(false);
    });
  });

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

describe("待确认指标只提供检索线索", () => {
  const text = "客护数量";
  const base = { value: "客户数量", score: 1, metadata: { kind: "base_only", source_metric_code: "SRC" } };
  const metric = { value: "客户数量", score: 1, code: "SRC" };
  function pending(candidates: unknown[], fragment = text) {
    return { text: fragment, resolution: {
      status: "needs_confirmation", metadata: { issue: "base_uncertain" }, candidates,
    } };
  }
  function context(mentions: unknown[]) {
    const matchMetricQuestion = vi.fn(() => Promise.resolve({ mentions }));
    const analysisBindMetrics = vi.fn(() => Promise.resolve({items: []}));
    const request = testRequestContext({ matchMetricQuestion, analysisBindMetrics } as unknown as BackendClient,
      new MemoryCommandBridge(), { originalMessage: "查" + text, inquiryTargetContext: { version: 1 } });
    return { request, matchMetricQuestion, analysisBindMetrics };
  }
  it("同一目录项以基础与正式身份重复出现时提示复核，不能签发编码或引用", async () => {
    const { request, matchMetricQuestion, analysisBindMetrics } = context([pending([metric, base])]);
    const prompt = await inquiryTargetReference(request, []);
    expect(prompt).toContain("metric_search");
    expect(prompt).toContain(metric.value);
    expect(prompt).not.toMatch(/SRC|binding_ref|current_question_metrics/);
    expect(await inquiryTargetReference(request, [])).toBe(prompt);
    const search: AgentMessage = {
      role: "toolResult", toolName: "metric_search", toolCallId: "discovery", timestamp: 2,
      isError: false, content: [], details: {kind: "analysis_catalog", status: "succeeded"},
    };
    expect(await inquiryTargetReference(request, [search])).not.toContain("metric_search_hint");
    expect(matchMetricQuestion).toHaveBeenCalledOnce();
    expect(analysisBindMetrics).not.toHaveBeenCalled();
    expect(catalogBindingState(request)).toEqual({});
  });
  it("同音异码、非满分、不同名、其他候选和原问以外的片段均不推定唯一口径", async () => {
    for (const mention of [
      pending([base, { ...metric, code: "OTHER" }]),
      pending([base, { ...metric, score: 0.99 }]),
      pending([base, { ...metric, value: "客户数量增量" }]),
      pending([base, metric, { ...metric, code: "OTHER" }]),
      pending([base, metric], "别的原文"),
    ]) {
      const { request, analysisBindMetrics } = context([mention]);
      expect(await inquiryTargetReference(request, [])).not.toContain("metric_search");
      expect(analysisBindMetrics).not.toHaveBeenCalled();
    }
  });
  it("上一轮待确认的检索词不进入本轮", async () => {
    const { request, analysisBindMetrics } = context([pending([base, metric])]);
    request.inquiryTargetContext = { version: 1, baseline: { ...baseline, sourceQuestion: text } };
    request.originalMessage = "换个话题";
    request.backend.resolveBusinessField = vi.fn(() =>
      Promise.resolve({ status: "resolved" as const, value: { codes: ["A"] } }));
    expect(await inquiryTargetReference(request, [])).not.toContain("metric_search_hint");
    expect(analysisBindMetrics).not.toHaveBeenCalled();
  });
  it("确有精确项时仍仅按原精确项绑定，提示不覆盖精确结果", async () => {
    const { request, analysisBindMetrics } = context([pending([base, metric]), {
      text, resolution: { status: "resolved", metadata: { match: "exact" }, value: { codes: ["DIRECT"] } },
    }]);
    expect(await inquiryTargetReference(request, [])).not.toContain("metric_search");
    expect(analysisBindMetrics).toHaveBeenCalledWith(["DIRECT"], expect.anything());
  });
});
