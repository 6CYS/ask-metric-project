import { describe, expect, it } from "vitest";
import {
  queryMembers,
  readNamedOrganizations,
} from "../src/business-context/organizationResolution.js";
import type { FieldResolution } from "../src/business-context/types.js";

const raw = ["甲行全称", "乙行", "尚未核实的银行"];
const question = "甲行、乙行、尚未核实的银行都能查询吗？";
const a = {
  rawValueIndex: 0,
  rawValue: raw[0],
  status: "resolved",
  match_kind: "exact",
  code: "001",
  name: raw[0],
  source_excerpt: "甲行",
};
const b = {
  rawValueIndex: 1,
  rawValue: raw[1],
  status: "resolved",
  match_kind: "exact",
  code: "002",
  name: raw[1],
  source_excerpt: "乙行",
};
const pending = {
  rawValueIndex: 2,
  rawValue: raw[2],
  status: "needs_confirmation",
  source_excerpt: raw[2],
};
const partialMembers = { codes: ["001", "002"], names: raw.slice(0, 2) };
function mixed(members: unknown[], extra = {}): FieldResolution {
  return {
    status: "needs_confirmation",
    metadata: { source_codes: ["001", "002"], partialMembers, members, ...extra },
  };
}

describe("逐项机构解析", () => {
  it("原文摘录和输入位置决定身份，待确认位置变动不影响其余对象", () => {
    for (let i = 0; i < 3; i++) {
      const members = [a, b, pending];
      const order = [...members.slice(i), ...members.slice(0, i)];
      const result = readNamedOrganizations(
        order.map((m) => String(m.rawValue)),
        mixed(order.map((m, rawValueIndex) => ({ ...m, rawValueIndex }))),
        question,
      );
      expect(result.kind).toBe("checked");
      if (result.kind !== "checked") continue;
      expect([...result.confirmed.codes].sort()).toEqual(["001", "002"]);
      expect(result.pending).toEqual([
        { index: 2 - i, status: "needs_confirmation", excerpt: raw[2] },
      ]);
      expect(queryMembers(result)?.unresolved_names).toEqual([raw[2]]);
    }
  });

  it.each(["corrected", "model_inferred", "contains"])(
    "%s 不能通过批次集合提升为已确认",
    (match_kind) => {
      const result = readNamedOrganizations(
        raw,
        mixed([{ ...a, match_kind }, b, pending]),
        question,
      );
      expect(result).toMatchObject({ kind: "checked", confirmed: { codes: ["002"] } });
      if (result.kind === "checked")
        expect(queryMembers(result)?.unresolved_names).toEqual(["甲行", raw[2]]);
    },
  );

  it("整句提及和目录精确命中都不能替代缺失的来源，不能猜测未公开项", () => {
    const unbound = { ...a, source_excerpt: undefined };
    const hidden = { rawValueIndex: 2, rawValue: "", status: "not_found" };
    const result = readNamedOrganizations(raw, mixed([unbound, b, hidden]), question);
    expect(result).toMatchObject({ kind: "checked", confirmed: { codes: ["002"] } });
    if (result.kind === "checked") {
      expect(queryMembers(result)).toBeUndefined();
      expect(result.pending.every((item) => !item.excerpt)).toBe(true);
    }
  });

  it.each(
    [
      [a, b],
      [a, b, b],
      [a, b, { ...pending, rawValueIndex: 42 }],
      [a, b, { ...pending, rawValue: "替换名称" }],
      [a, b, { ...pending, code: "003" }],
      [a, { ...b, name: "错误名称" }, pending],
      [{ ...a, source_excerpt: "另一个名称" }, b, pending],
      [{ ...a, match_kind: "unsupported" }, b, pending],
    ].map((members) => ({ members })),
  )("成员缺失、重复、矛盾、越界均拒绝使用旧集合", ({ members }) => {
    expect(readNamedOrganizations(raw, mixed(members), question)).toEqual({ kind: "invalid" });
  });

  it("重复别名只按编码计一次，同时保留需确认的同名项", () => {
    const alias = { ...a, rawValueIndex: 1, rawValue: "甲行" };
    const result = readNamedOrganizations(
      ["甲行全称", "甲行", String(raw[2])],
      mixed([a, alias, pending], { partialMembers: { codes: ["001"], names: [a.name] } }),
      question,
    );
    expect(result).toMatchObject({
      kind: "checked",
      confirmed: { codes: ["001"] },
      pending: [{ index: 2 }],
    });
  });

  it("历史编码只复核已确认身份，不能凭同批另一个名称扩大范围", () => {
    const member = {
      rawValueIndex: 0,
      rawValue: "001",
      code: "001",
      name: "甲行",
      match_kind: "exact",
      status: "resolved",
    };
    const result: FieldResolution = {
      status: "resolved",
      value: { codes: ["001"], names: ["甲行"] },
      metadata: { members: [member], source_codes: [] },
    };
    expect(
      readNamedOrganizations(["001"], result, "还是刚才那家", { trustedCodes: ["001"] }),
    ).toMatchObject({ confirmed: { codes: ["001"] } });
    expect(
      readNamedOrganizations(["001"], result, "还是刚才那家", { trustedCodes: ["002"] }),
    ).toHaveProperty("kind", "mismatch");
    expect(readNamedOrganizations(["001"], result, "查001的余额")).toMatchObject({
      confirmed: { codes: ["001"] },
    });
    expect(readNamedOrganizations(["001"], result, "查10012的余额")).not.toMatchObject({
      confirmed: { codes: ["001"] },
    });
    const byName = {
      ...result,
      metadata: { members: [{ ...member, rawValue: "甲行" }], source_codes: [] },
    };
    expect(readNamedOrganizations(["甲行"], byName, "查001的余额")).toMatchObject({
      confirmed: { codes: ["001"] },
    });
    expect(readNamedOrganizations(["甲行"], byName, "查10012的余额").kind).toBe("mismatch");
  });

  it("没有相应待确认成员时，不接受嵌套名称标记", () => {
    expect(
      readNamedOrganizations(
        raw.slice(0, 2),
        {
          status: "resolved",
          value: partialMembers,
          metadata: {
            members: [a, b],
            source_codes: ["001", "002"],
            pending_source_codes: ["001"],
          },
        },
        question,
      ),
    ).toEqual({ kind: "invalid" });
  });

  it("旧版回执中的未提及名称不能标成用户原称，也不能据此执行部分查询", () => {
    const result = readNamedOrganizations(
      ["甲行", "模型猜测的名称"],
      {
        status: "not_found",
        metadata: {
          partialMembers: { codes: ["001"], names: ["甲行"] },
          issues: [{ rawValue: "模型猜测的名称" }],
        },
      },
      "甲行和远方银行可查吗？",
    );
    expect(result).toMatchObject({
      kind: "checked",
      confirmed: { codes: ["001"] },
      pending: [{ index: 1 }],
    });
    expect(JSON.stringify(result)).not.toContain("模型猜测的名称");
    if (result.kind === "checked") expect(queryMembers(result)).toBeUndefined();
  });

  it.each([
    { issues: [{ rawValueIndex: 0, rawValue: a.rawValue, reason: "not_found" }] },
    { corrections: [{ raw: "甲行", corrected_code: "001", corrected_name: a.name }] },
    { resolution_source: "corrected" },
  ])("汇总来源或问题项与精确成员冲突时拒绝执行", (metadata) => {
    const result = readNamedOrganizations(
      raw.slice(0, 2),
      {
        status: "resolved",
        value: partialMembers,
        metadata: { members: [a, b], source_codes: ["001", "002"], ...metadata },
      },
      question,
    );
    expect(result.kind).toBe("invalid");
  });

  it("旧版混合回执不能从去重集合推断纠错、缺位或无来源的正式名", () => {
    const legacy: FieldResolution = {
      status: "ambiguous",
      metadata: { partialMembers, issues: [{ rawValue: raw[2] }] },
    };
    for (const text of [question, "查这些机构"]) {
      const result = readNamedOrganizations(raw, legacy, text);
      expect(result).toMatchObject({ kind: "checked", confirmed: { codes: [] } });
      if (result.kind === "checked") expect(queryMembers(result)).toBeUndefined();
    }
  });
});
