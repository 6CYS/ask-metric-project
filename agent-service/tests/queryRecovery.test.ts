import {describe, expect, it} from "vitest";
import type {BackendClient} from "../src/backendClient.js";
import {analysisCandidates, catalogBindingState, catalogBindingView, inheritAnalysisState, restoreAnalysisDiscovery} from "../src/analysis/bindings.js";
import {publishedChoices} from "../src/inquiry/comparisonPlan.js";
import {MemoryCommandBridge, testRequestContext} from "../src/tools/testUtils.js";

const request = (backend = {} as BackendClient) => testRequestContext(backend, new MemoryCommandBridge());
describe("目录发现与正式身份分离", () => {
  it("模型目录保留源指标族和已有口径，正式指标仍使用各自短引用", () => {
    const context = request();
    const source = {items: [
      {code: "M1", name: "测试金额当日数", source_metric_code: "BASE1", base_name: "测试金额", value_basis: "当日数",
        unit: "元", semantic_source: "正式指标目录", semantic_status: "catalog_only", binding_ref: "signed-current",
        metadata_version: "private-version"},
      {code: "M2", name: "测试金额较同期", source_metric_code: "BASE1", base_name: "测试金额", value_basis: "较同期",
        unit: "元", semantic_source: "正式指标目录", semantic_status: "catalog_only", binding_ref: "signed-difference"},
    ]};
    const before = structuredClone(source), view = catalogBindingView(context, source) as {items: Array<Record<string, unknown>>};
    expect(view.items).toMatchObject([
      {code: "M1", source_metric_code: "BASE1", base_name: "测试金额", value_basis: "当日数",
        semantic_source: "正式指标目录", semantic_status: "catalog_only", binding_ref: "k1"},
      {code: "M2", source_metric_code: "BASE1", base_name: "测试金额", value_basis: "较同期",
        semantic_source: "正式指标目录", semantic_status: "catalog_only", binding_ref: "k2"},
    ]);
    expect(JSON.stringify(view)).not.toMatch(/signed-current|signed-difference|private-version/);
    expect(source).toEqual(before);
  });

  it.each([true, false])("同签名的简版资料与正式比较合并后，可用原短号继续查差额，简版先到 %s", briefFirst => {
    const brief = {code:"D", name:"费用变动", binding_ref:"signed-D", value_basis:"较同期", unit:"元"};
    const full = {...brief, base_metric_code:"B", comparison_period:"yoy"};
    const context = request(), receipts = [];
    for (const item of briefFirst ? [brief, full] : [full, brief]) {
      const kind = item === brief ? "alias" : "code";
      catalogBindingView(context, [item], undefined, kind);
      const isolated = request();
      catalogBindingView(isolated, [item], undefined, kind);
      receipts.push({kind:"analysis_catalog", status:"succeeded",
        candidate_map:analysisCandidates(isolated), binding_map:catalogBindingState(isolated)});
    }
    const restored = request();
    restoreAnalysisDiscovery(restored, receipts);
    for (const current of [context, restored]) {
      expect(publishedChoices(analysisCandidates(current), "B", "yoy")).toMatchObject([{code:"D", binding_ref:"k1"}]);
      expect(catalogBindingState(current)).toMatchObject({k1:"signed-D", "code:D":"signed-D"});
    }
  });

  it("换版只用新资料，不沿用旧的比较或短号", () => {
    const context = request();
    const brief = {code:"D", name:"费用变动", binding_ref:"signed-D", value_basis:"较同期"};
    catalogBindingView(context, [{...brief, base_metric_code:"B", comparison_period:"yoy"}], undefined, "code");
    catalogBindingView(context, [{...brief, binding_ref:"new-D"}], undefined, "code");
    expect(publishedChoices(analysisCandidates(context), "B", "yoy")).toEqual([]);
    expect(catalogBindingState(context)["code:D"]).toBe("new-D");
  });

  it("同版本比较身份冲突，不能按最后一次读取擅选基础指标", () => {
    const context = request();
    const full = {code:"D", name:"费用变动", binding_ref:"signed-D", value_basis:"较同期", base_metric_code:"B"};
    catalogBindingView(context, [full]);
    expect(() => catalogBindingView(context, [{...full, base_metric_code:"C"}], undefined, "code")).toThrow();
    const restored = request();
    restoreAnalysisDiscovery(restored, ["B", "C"].map(base_metric_code => ({
      kind:"analysis_catalog", status:"succeeded", candidate_map:[{...full, base_metric_code, binding_ref:"k1"}],
      binding_map:{"code:D":"signed-D", k1:"signed-D"},
    })));
    expect(analysisCandidates(restored)).toEqual([]);
    expect(catalogBindingState(restored)).toEqual({});
  });

  it("旧目录缺少来源和审核信息时不补造", () => {
    const view = catalogBindingView(request(), {items: [{code: "M1", name: "测试金额较同期", binding_ref: "signed-ref"}]}) as {
      items: Array<Record<string, unknown>>};
    expect(view.items).toEqual([{code: "M1", name: "测试金额较同期", binding_ref: "k1"}]);
  });

  it.each([undefined, "", "incorrect-signed-ref"])("近似推荐保留定义但不注册引用：%s", binding_ref => {
    const context = request();
    const suggestion = {code: "M1", name: "测试户数", explanation: "测试业务含义", description: "测试口径",
      match_type: "semantic", score: 0.8, ...(binding_ref === undefined ? {} : {binding_ref})};
    const view = catalogBindingView(context, {items: [], semantic_suggestions: [suggestion]}) as {
      semantic_suggestions: Array<Record<string, unknown>>};
    expect(view.semantic_suggestions[0]).toMatchObject({explanation: "测试业务含义", description: "测试口径", score: 0.8});
    expect(view.semantic_suggestions[0]).not.toHaveProperty("binding_ref");
    expect(analysisCandidates(context)).toEqual([]);
    expect(catalogBindingState(context)).toEqual({});
  });

  it("恢复时缺少配对的短引用不得被新检索再次分配", () => {
    const context = request();
    restoreAnalysisDiscovery(context, [{kind:"analysis_catalog",status:"succeeded",
      candidate_map:[{code:"old",name:"未核实",binding_ref:"k1"}],binding_map:{k1:"unknown"}}]);
    catalogBindingView(context,[{code:"fresh",name:"当前指标",binding_ref:"signed-current"}]);
    expect(catalogBindingState(context)).not.toHaveProperty("k1");
    expect(catalogBindingState(context)).toHaveProperty("k2","signed-current");
  });

  it.each(["dropped","returned","original","catalog","legacy"])(
    "缺少签名、两处映射同时换成其他已签发字段均不复用旧号 %s", variant => {
      const context = request();
      const signed = variant === "legacy"
        ? Buffer.from(JSON.stringify({c:"B",v:1})).toString("base64url") + ".proof"
        : "m1." + Buffer.from("B").toString("base64url") + ".version.proof";
      const other = ["returned","original"].includes(variant) ? "signed-other" : signed;
      const item = {code:"A",name:"甲",binding_ref:"k1"};
      const original = {...item,binding_ref:"signed-original"};
      restoreAnalysisDiscovery(context, [{
        kind:variant === "catalog" || variant === "legacy" ? "analysis_catalog" : "analysis_evidence",
        status:"succeeded", candidate_map:[item],binding_map:variant === "dropped" ? {} : {k1:other,"code:A":other},
        ...(variant === "returned" ? {followup_metrics:[original]} : {}),
        ...(variant === "original" ? {metric_descriptors:[original]} : {}),
      }]);
      catalogBindingView(context,[{code:"fresh",name:"当前指标",binding_ref:"signed-current"}]);
      expect(catalogBindingState(context)).not.toHaveProperty("k1");
      expect(catalogBindingState(context)).not.toHaveProperty("code:A");
      expect(catalogBindingState(context)).toHaveProperty("k2","signed-current");
    },
  );
  it("恢复原生回执不将语义推荐升级为正式候选", () => {
    const context = request();
    restoreAnalysisDiscovery(context, [{kind: "analysis_catalog", status: "succeeded",
      binding_map: {"code:M1": "bad-ref", k1: "bad-ref", "code:M2": "good-ref", k2: "good-ref"},
      candidate_map: [{code: "M1", name: "近似", binding_ref: "k1", match_type: "semantic"},
        {code: "M2", name: "正式", binding_ref: "k2", match_type: "exact"}]}]);
    expect(analysisCandidates(context)).toMatchObject([{code: "M2"}]);
    expect(catalogBindingState(context)).toEqual({"code:M2": "good-ref", k2: "good-ref"});
  });

  it("恢复来源随正式回执和子任务传递，不作为模型可填写的目录字段", () => {
    const context = request(), source = {operation_id: "op", plan_ref: "plan", step_id: "step", target_ref: "target",
      original_message: "存款有多少", metric_expression: "存款"};
    const view = catalogBindingView(context, {items: [{code: "M1", name: "测试存款余额", match_type: "contains",
      binding_ref: "signed-ref"}]}, source) as {items: Array<Record<string, unknown>>};
    expect(view.items[0]).not.toHaveProperty("query_recovery");
    const restored = request();
    restoreAnalysisDiscovery(restored, [{kind: "analysis_catalog", status: "succeeded",
      candidate_map: analysisCandidates(context), binding_map: catalogBindingState(context)}]);
    const child = {...restored, operationId: "op:step"};
    inheritAnalysisState(restored, child);
    expect(analysisCandidates(child)).toMatchObject([{code: "M1", query_recovery: source}]);
    expect(catalogBindingState(child)).toEqual({"code:M1": "signed-ref", k1: "signed-ref"});
  });
});
