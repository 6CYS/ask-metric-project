import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { BackendClient } from "../src/backendClient.js";
import { buildInquiryChart } from "../src/inquiry/chartTool.js";
import { MemoryCommandBridge, testRequestContext } from "../src/tools/testUtils.js";

// 隔离的正式字段夹具，检查已有事实的展示组合，不调用模型或指标服务。
function source(codes = ["P", "R"], orgs = ["A", "B"], prefix = "run") {
  return {
    ref: prefix,
    evidence: {
      kind: "analysis_evidence",
      status: "succeeded",
      metric_descriptors: codes.map((code) => ({
        code,
        name: code,
        value_basis: code.endsWith("Y") ? "较同期" : "当日数",
      })),
      evidence_items: codes.flatMap((code) =>
        orgs.map((org) => ({
          ref: `${prefix}.${code}.${org}`,
          type: "fact",
          metric_code: code,
          metric_name: code,
          org_code: org,
          org_name: `${org}行`,
          date: "2026-08-27",
          unit: "元",
          value: "10.00",
          display: "10.00元",
        })),
      ),
    },
  };
}

const layout = {
  title: "经营对比",
  sections: [
    { id: "profit", title: "盈利表现", metric_codes: ["RY", "PY", "R", "P"], table: true },
  ],
};
const user: AgentMessage = { role: "user", content: "对比经营情况", timestamp: 1 };
const receipt: Extract<AgentMessage, { role: "toolResult" }> = {
  role: "toolResult",
  toolName: "topic_query",
  toolCallId: "topic",
  timestamp: 2,
  content: [],
  isError: false,
  details: {
    topic_execution: {
      completed: true,
      report_plan: {
        id: "finance",
        version: "v1",
        text: "说明",
        org_codes: ["A", "B"],
        report_layout: layout,
      },
    },
  },
};
function request(messages: AgentMessage[] = [user, receipt]) {
  return testRequestContext({} as BackendClient, new MemoryCommandBridge(), {
    originalMessage: "对比经营情况",
    turnMessages: () => Promise.resolve(messages),
  });
}

describe("查询方案沿用正文事实配图", () => {
  it("旧回执的布局不能改变普通事实图或显式选图", async () => {
    const input = source();
    for (const messages of [[user], [user, receipt], [user, receipt, user]]) {
      expect(
        (await buildInquiryChart([input], undefined, request(messages))).charts.map(
          (chart) => chart.type,
        ),
      ).toEqual(["bar", "bar"]);
    }
    const refs = input.evidence.evidence_items.map((atom) => atom.ref);
    expect(
      (
        await buildInquiryChart([input], { type: "bar", evidence_refs: refs }, request())
      ).charts.map((chart) => chart.type),
    ).toEqual(["bar", "bar"]);
  });
});

function signedAmounts(orgs = ["A"]) {
  const sample = source(["P", "R"], orgs);
  const evidence = {
    ...sample.evidence,
    evidence_items: sample.evidence.evidence_items.map((item) => ({
      ...item,
      unit: null,
      value_policy: "source_raw_v1",
    })),
  };
  const refs = evidence.evidence_items.map((item) => item.ref);
  const formats = Object.fromEntries(
    refs.map((ref, index) => [
      ref,
      {
        kind: "money",
        verified_amount: true,
        unit: "万元",
        value: index ? "1.25" : "-0.001247",
        display: index ? "1.25万元" : "负值，绝对值小于0.01万元",
      },
    ]),
  );
  return { input: { ...sample, evidence }, refs, formats };
}

describe("方案显式选择比较图", () => {
  it("签发金额可以按所选指标顺序对比，未选择时不自动合成跨指标图", async () => {
    const { input, refs, formats } = signedAmounts();
    const selected = [refs[1]!, refs[0]!];
    const chart = await buildInquiryChart(
      [input],
      { type: "bar", evidence_refs: selected },
      request(),
      refs,
      undefined,
      formats,
    );
    expect(chart.charts).toMatchObject([
      {
        type: "bar",
        category_kind: "metric",
        source_refs: selected,
        unit: "万元",
        points: [
          { name: "R", value: "1.25" },
          { name: "P", value: "-0.001247", display: "负值，绝对值小于0.01万元" },
        ],
      },
    ]);
    expect(
      (await buildInquiryChart([input], undefined, request(), refs, undefined, formats)).charts,
    ).toEqual([]);
  });
  it("机构分组要求完整的已签发金额矩阵", async () => {
    const { input, refs, formats } = signedAmounts(["A", "B"]);
    const grouped = (chosen: string[]) =>
      buildInquiryChart(
        [input],
        {
          type: "grouped_bar",
          evidence_refs: chosen,
        },
        request(),
        refs,
        undefined,
        formats,
      );
    expect((await grouped(refs)).charts).toMatchObject([
      {
        type: "grouped_bar",
        unit: "万元",
        categories: ["P", "R"],
        source_refs: [refs[0], refs[2], refs[1], refs[3]],
      },
    ]);
    expect((await grouped(refs.slice(0, 3))).charts).toEqual([]);
  });
  it.each(["不同日期", "不同基期", "单位不一致", "单位缺失", "未经签发", "非金额", "无关引用"])(
    "%s时不把数值混作跨指标图",
    async (mode) => {
      const { input, refs, formats } = signedAmounts();
      if (mode === "不同日期") input.evidence.evidence_items[1]!.date = "2026-07-31";
      if (mode === "不同基期") input.evidence.metric_descriptors[1]!.value_basis = "较同期";
      if (mode === "单位不一致") formats[refs[1]!]!.unit = "元";
      if (mode === "单位缺失") formats[refs[1]!]!.unit = "";
      if (mode === "未经签发") formats[refs[1]!]!.verified_amount = false;
      if (mode === "非金额") formats[refs[1]!]!.kind = "ratio";
      if (mode === "无关引用") refs[1] = "another.run";
      const selected = await buildInquiryChart(
        [input],
        { type: "bar", evidence_refs: refs },
        request(),
        refs,
        undefined,
        formats,
      );
      expect(selected.charts).toEqual([]);
    },
  );
});
