import { describe, expect, it } from "vitest"
import { exportRelations, previewRelations } from "../src/lib/metricRelationTransfer"
import type { MetricRelation } from "../src/types/metricRelationships"

const entry: MetricRelation = {
  id: "r1",
  parent: "RATE",
  kind: "ratio",
  children: ["A", "B"],
  status: "approved",
  source: "占比",
  origin: "managed",
  editable: true,
}
const preset: MetricRelation = { ...entry, id: "preset", origin: "topic", editable: false }
const metrics = ["A", "B", "RATE", "C"].map((metric_code) => ({
  metric_code,
  enabled: metric_code !== "C",
}))
const all = [entry, preset]
const file = exportRelations(all, "v1")
const preview = (items: unknown[], revision = "v1") =>
  previewRelations(JSON.stringify({ ...file, items, revision }), all, metrics, "v1")
const item = file.items[0]!

describe("指标关系批量交换", () => {
  it("只导出可维护关系，原文件回读无改动，不将未列出的关系标记删除", () => {
    expect(file.items).toHaveLength(1)
    expect(preview(file.items)[0]?.action).toBe("无变化")
    expect(preview([])).toEqual([])
  })
  it("按关系标识预填，保留分子分母顺序，原关系不变", () => {
    const [change] = preview([{ ...item, children: ["B", "A"] }])
    expect(change?.action).toBe("编辑")
    expect(change?.fields?.children).toEqual(["B", "A"])
    expect(change?.current).toBe(entry)
    expect(entry.children).toEqual(["A", "B"])
  })
  it("新增只能预填草稿，不能从文件启用或停用", () => {
    const draft = { ...item, id: undefined, status: "draft", kind: "classification" }
    expect(preview([draft])[0]?.action).toBe("新增")
    expect(preview([{ ...draft, status: "approved" }])[0]?.error).toBeTruthy()
    expect(preview([{ ...item, status: "retired" }])[0]?.error).toBeTruthy()
  })
  it("旧版本、未知格式和错误结构不进入预览", () => {
    expect(() => preview([item], "v0")).toThrow(/版本/)
    expect(() => previewRelations("{}", all, metrics, "v1")).toThrow(/格式/)
    expect(() => previewRelations("{", all, metrics, "v1")).toThrow(/JSON/)
  })
  it("重复标识两行均禁止载入", () => {
    expect(preview([item, { ...item, source: "变化" }]).every((row) => row.error)).toBe(true)
  })
  it.each([
    { id: "preset" },
    { id: "unknown" },
    { parent: "B", children: ["RATE", "A"] },
    { editable: true },
    { children: ["A"] },
    { children: ["A", "B", "C"] },
    { children: ["RATE", "B"] },
    { children: ["A", "A"] },
    { children: ["A", "C"] },
    { children: ["A", "unknown"] },
    { source: " " },
    { kind: "constructor" },
  ])("阻止越权或不合法的输入 %j", (patch) => {
    const row = preview([{ ...item, ...patch }])[0]
    expect(row?.error).toBeTruthy()
    expect(row?.fields).toBeUndefined()
  })
})
