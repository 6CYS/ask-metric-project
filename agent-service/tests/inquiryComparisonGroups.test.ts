import {expect, it} from "vitest";
import {inquiryEvidenceView} from "../src/inquiry/view.js";

const fact = (ref: string, date: string, value: string) => ({ref, date, value, type: "fact", metric_code: "M",
  org_code: "A", unit: "元", display: value, step_ids: ["s1"]});
const atoms = [fact("receipt.late", "2026-07-31", "1.00000000000000000001"),
  {...fact("receipt.other", "2026-07-31", "2"), metric_code: "X", unit: "%"},
  fact("receipt.early", "2026-06-30", "1")];
const group = {kind: "adjacent_values", metric_code: "M", input_refs: ["receipt.early", "receipt.late"],
  relation: "lt", direction: "increase"};
const evidence = {status: "succeeded", complete: true, evidence_items: atoms,
  metric_descriptors: [{code: "M", unit: "元", value_basis: "当日数"}], comparison_groups: [group]};

it("使用原事实的稳定短引用，保留后端的十进制比较结果", () => {
  expect(inquiryEvidenceView(evidence, "e7")).toMatchObject({
    comparison_groups: [{...group, input_refs: ["e7.v3", "e7.v1"]}],
  });
});

it("不暴露缺失、混用或不可引用的事实比较", () => {
  for (const ref of ["missing", "receipt.early", "receipt.other"]) {
    const comparison_groups = [{...group, input_refs: ["receipt.early", ref]}];
    expect(inquiryEvidenceView({...evidence, comparison_groups}, "e7")).not.toHaveProperty("comparison_groups");
  }
  expect(inquiryEvidenceView({...evidence, evidence_items: atoms.map(atom => ({...atom, display: ""}))}, "e7"))
    .not.toHaveProperty("comparison_groups");
});

it("保留双机构正式变动方向和金额对比限制，禁止传递未经核验的附加字段", () => {
  const change = {kind: "organization_changes", metric_code: "M", relation: "gt", role: "difference",
    directions: ["increase", "decrease"], period: "mom", rate_comparable: false};
  const comparison_groups = [{...change, input_refs: ["left", "right"], note: "omitted"}];
  const evidence_items = [fact("left", "2026-07-31", "2"), {...fact("right", "2026-07-31", "-1"), org_code: "B"}];
  const source = {...evidence, comparison_groups, evidence_items,
    metric_descriptors: [{code: "M", unit: "元", value_basis: "较上月"}]};
  expect(inquiryEvidenceView(source, "e1")).toHaveProperty("comparison_groups",
    [{...change, input_refs: ["e1.v1", "e1.v2"]}]);
});
